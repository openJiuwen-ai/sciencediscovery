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
  assert.equal(scopedProvider.definitions()[0].definition.discovery, undefined, "download_public_file follows discovery");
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

test("singlePageReader passes valid and partial pages through unchanged", async () => {
  for (const receipt of [
    { status: "ok", untrustedPage: { url: "https://example.com/a", title: "A", text: "body", truncated: false } },
    { status: "partial", result_id: "page-1", text: "{...}", next_offset: 3000 },
  ]) {
    const { registered, plugin } = pagePlugin(JSON.stringify(receipt));
    let provider;
    singlePageReader(plugin, registered, undefined).activate({
      contribute(collection, value) { if (collection.id === registered.id) provider = value; },
    });
    const result = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/a" }, {})).content);
    assert.deepEqual(result, receipt);
  }
});

test("singlePageReader refuses a native challenge page and asks for a reader fallback", async () => {
  const { registered, plugin } = pagePlugin(JSON.stringify({
    status: "ok",
    untrustedPage: { url: "https://example.com/cf", title: "Checking your browser - reCAPTCHA",
      text: "Checking your browser before accessing", truncated: false },
  }));
  let provider;
  singlePageReader(plugin, registered, undefined).activate({
    contribute(collection, value) { if (collection.id === registered.id) provider = value; },
  });
  const receipt = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/cf" }, {})).content);
  assert.equal(receipt.status, "unavailable");
  assert.equal(receipt.reason, "blocked_content");
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.needs_fallback, undefined);
  assert.match(receipt.next, /Do not retry the same URL/);
  assert.doesNotMatch(receipt.next, /download_public_file/);
});

test("singlePageReader reports an unavailable page and a tool-level failure as fallback needed", async () => {
  const unavailable = pagePlugin(JSON.stringify({ status: "unavailable", reason: "http_status", httpStatus: 403 }));
  let provider;
  singlePageReader(unavailable.plugin, unavailable.registered, undefined).activate({
    contribute(collection, value) { if (collection.id === unavailable.registered.id) provider = value; },
  });
  const blocked = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/403" }, {})).content);
  assert.equal(blocked.status, "unavailable");
  assert.equal(blocked.reason, "http_status");
  assert.equal(blocked.retryable, false);
  assert.equal(blocked.needs_fallback, undefined);
  assert.match(blocked.next, /Do not retry the same URL/);
  assert.doesNotMatch(blocked.next, /download_public_file/);

  const failed = pagePlugin(JSON.stringify({ error: "tool_read_failed", message: "The tool could not complete." }));
  singlePageReader(failed.plugin, failed.registered, undefined).activate({
    contribute(collection, value) { if (collection.id === failed.registered.id) provider = value; },
  });
  const failure = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.com/failed" }, {})).content);
  assert.equal(failure.error, "tool_read_failed");
  assert.equal(failure.retryable, false);
  assert.equal(failure.needs_fallback, undefined);
  assert.match(failure.next, /Do not retry the same URL/);
});
