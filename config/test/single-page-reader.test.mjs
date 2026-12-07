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
