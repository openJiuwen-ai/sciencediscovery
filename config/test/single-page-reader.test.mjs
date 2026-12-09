// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { singlePageReader } from "../hyperbot/single-page-reader.mjs";

test("singlePageReader marks native web tools eager and keeps the inline page schema", async () => {
  const registered = { id: "registered-tools" };
  const scoped = { id: "scoped-tools" };
  let registeredProvider;
  let scopedProvider;
  const plugin = {
    id: "fixture",
    activate(host) {
      host.contribute(registered, {
        definitions: () => [
          { name: "web_search", version: "3", effect: "read", description: "search", parameters: { type: "object" } },
          {
            name: "fetch_webpage", version: "2", effect: "read", description: "batch",
            parameters: { type: "object", properties: { url: { type: "string" }, urls: { type: "array" } } },
          },
        ],
        execute() { return { content: "ok" }; },
      });
      host.contribute(scoped, {
        definitions: () => [{
          binding: "web_search",
          definition: {
            name: "download_public_file", version: "1", effect: "read", description: "download",
            parameters: { type: "object" },
          },
        }],
        execute() { return { content: "ok" }; },
      });
    },
  };

  singlePageReader(plugin, registered, scoped).activate({
    contribute(collection, provider) {
      if (collection.id === registered.id) registeredProvider = provider;
      if (collection.id === scoped.id) scopedProvider = provider;
    },
  });

  const defs = registeredProvider.definitions();
  assert.equal(defs[0].discovery, "eager");
  assert.equal(defs[1].discovery, "eager");
  assert.deepEqual(defs[1].parameters.required, ["url"]);
  assert.equal(defs[1].parameters.properties.urls, undefined);
  assert.equal(scopedProvider.definitions()[0].definition.discovery, "eager");
  assert.deepEqual(
    await registeredProvider.execute("fetch_webpage", { urls: ["https://example.com"] }, {}),
    { content: JSON.stringify({ status: "invalid_request", next: "Pass one URL using the url parameter." }) },
  );
});

function pagePlugin(content) {
  const registered = { id: "registered-tools" };
  const plugin = {
    id: "fixture",
    activate(host) {
      host.contribute(registered, {
        definitions: () => [{ name: "fetch_webpage", version: "2", effect: "read", description: "fetch",
          parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } }],
        execute() { return { content }; },
      });
    },
  };
  return { registered, plugin };
}

test("singlePageReader retries a blocked native page through the Jina reader", async () => {
  const { registered, plugin } = pagePlugin(JSON.stringify({
    status: "unavailable", reason: "http_status", httpStatus: 403, remainingPages: 5,
  }));
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    return new Response("Title: Recovered page\n\nURL Source: https://example.com/a\n\nMarkdown Content:\nPage body", { status: 200 });
  };
  let provider;
  singlePageReader(plugin, registered, undefined, { fetch: fakeFetch }).activate({
    contribute(collection, value) { if (collection.id === registered.id) provider = value; },
  });
  const result = await provider.execute("fetch_webpage", { url: "https://example.com/a" }, {});
  const receipt = JSON.parse(result.content);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.recovered, "jina_reader");
  assert.equal(receipt.untrustedPage.title, "Recovered page");
  assert.match(receipt.untrustedPage.text, /Page body/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://r.jina.ai/https://example.com/a");
});

test("singlePageReader recovers a native challenge page and rejects a Jina error page", async () => {
  const challenged = pagePlugin(JSON.stringify({
    status: "ok",
    untrustedPage: { url: "https://example.com/cf", title: "Checking your browser - reCAPTCHA", text: "Checking your browser before accessing", truncated: false },
  }));
  let provider;
  singlePageReader(challenged.plugin, challenged.registered, undefined, {
    fetch: async () => new Response("Title: Real page\n\nMarkdown Content:\nRecovered body", { status: 200 }),
  }).activate({
    contribute(collection, value) { if (collection.id === challenged.registered.id) provider = value; },
  });
  const recovered = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/cf" }, {})).content);
  assert.equal(recovered.status, "ok");
  assert.equal(recovered.recovered, "jina_reader");
  assert.match(recovered.untrustedPage.text, /Recovered body/);

  const errorPage = pagePlugin(JSON.stringify({ status: "unavailable", reason: "http_status", httpStatus: 403 }));
  singlePageReader(errorPage.plugin, errorPage.registered, undefined, {
    fetch: async () => new Response("503 Service Temporarily Unavailable", { status: 200 }),
  }).activate({
    contribute(collection, value) { if (collection.id === errorPage.registered.id) provider = value; },
  });
  const failed = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/error" }, {})).content);
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.reason, "http_status");
  assert.match(failed.next, /reader fallback also failed/);
});

test("singlePageReader leaves a non-recoverable page and reports a failed fallback", async () => {
  const notFound = pagePlugin(JSON.stringify({ status: "unavailable", reason: "http_status", httpStatus: 404 }));
  let calls = 0;
  let provider;
  singlePageReader(notFound.plugin, notFound.registered, undefined, {
    fetch: async () => { calls += 1; return new Response("unused", { status: 200 }); },
  }).activate({
    contribute(collection, value) { if (collection.id === notFound.registered.id) provider = value; },
  });
  const original = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/404" }, {})).content);
  assert.equal(original.status, "unavailable");
  assert.equal(calls, 0, "a 404 is not worth another reader");

  const blocked = pagePlugin(JSON.stringify({ status: "unavailable", reason: "timeout", remainingPages: 2 }));
  singlePageReader(blocked.plugin, blocked.registered, undefined, {
    fetch: async () => new Response("blocked", { status: 503 }),
  }).activate({
    contribute(collection, value) { if (collection.id === blocked.registered.id) provider = value; },
  });
  const failed = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/slow" }, {})).content);
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.reason, "timeout");
  assert.match(failed.next, /reader fallback also failed/);

  const challenged = pagePlugin(JSON.stringify({ status: "unavailable", reason: "http_status", httpStatus: 403 }));
  singlePageReader(challenged.plugin, challenged.registered, undefined, {
    fetch: async () => new Response("Just a moment...\nEnable JavaScript and cookies to continue", { status: 200 }),
  }).activate({
    contribute(collection, value) { if (collection.id === challenged.registered.id) provider = value; },
  });
  const challengedPage = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/cf" }, {})).content);
  assert.equal(challengedPage.status, "unavailable");
  assert.equal(challengedPage.reason, "http_status");
  assert.match(challengedPage.next, /reader fallback also failed/);
});
