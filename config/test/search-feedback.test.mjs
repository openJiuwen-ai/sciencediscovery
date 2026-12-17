// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the License);

import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { noteRelayFailure, searchFeedback } from "../hyperbot/search-feedback.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

/** A search tool shaped like Hyperbot's: it runs in a scope of its own and reports any failure the same way. */
function searchPlugin(relay) {
  const registered = { id: "registered-tools" };
  const inner = new AsyncLocalStorage();
  let executions = 0;
  const plugin = {
    id: "fixture",
    activate(host) {
      host.contribute(registered, {
        definitions: () => [
          { name: "web_search", version: "3", effect: "read", description: "search", parameters: { type: "object" } },
          { name: "fetch_webpage", version: "2", effect: "read", description: "fetch", parameters: { type: "object" } },
        ],
        async execute(tool, _parameters, _context) {
          executions += 1;
          if (tool !== "web_search") return { content: JSON.stringify({ status: "ok", untrustedPage: { text: "page" } }) };
          // As in the host extension: the relay reply is read while the search call is in progress.
          const response = await inner.run({}, async () => noteRelayFailure(await relay()));
          return response.ok
            ? { content: JSON.stringify({ status: "ok", untrustedSources: [{ title: "hit" }] }), kept: "field" }
            : { content: JSON.stringify({ status: "unavailable", untrustedSources: [] }), kept: "field" };
        },
      });
    },
  };
  return { plugin, registered, executions: () => executions };
}

const relayReply = (status, failure) => new Response(JSON.stringify({ error: "relay" }), {
  status, headers: failure ? { "x-sd-search-failure": failure } : {},
});

function wrap(source) {
  let provider;
  searchFeedback(source.plugin, source.registered).activate({
    contribute(collection, value) { if (collection.id === source.registered.id) provider = value; },
  });
  return provider;
}

/** A refusal is remembered per run for the life of the process, so each test names its own runs. */
const run = (runId) => ({ runId });

test("searchFeedback tells the model why the relay refused a search and leaves every other reply alone", async () => {
  let reply = relayReply(502, "provider_refused");
  const source = searchPlugin(() => reply);
  const provider = wrap(source);
  const refused = JSON.parse((await provider.execute("web_search", { queries: ["a"] }, run("refused"))).content);
  assert.equal(refused.status, "unavailable");
  assert.equal(refused.reason, "provider_refused");
  assert.equal(refused.code, "WEB_SEARCH_REJECTED");
  assert.equal(refused.retryable, false);
  assert.deepEqual(refused.untrustedSources, []);
  assert.match(refused.next, /Do not call web_search again in this run/);
  assert.match(refused.next, /Changing query words cannot repair this/);

  // A refusal without provider access has its own reason.
  reply = relayReply(503, "not_configured");
  const unconfigured = JSON.parse((await provider.execute("web_search", { queries: ["b"] }, run("unconfigured"))).content);
  assert.equal(unconfigured.reason, "not_configured");
  assert.equal(unconfigured.code, "WEB_SEARCH_NOT_CONFIGURED");
});

test("searchFeedback keeps Hyperbot's reply when the relay named no refusal or the tool did not fail", async () => {
  let reply = relayReply(502, "provider_refused");
  const source = searchPlugin(() => reply);
  const provider = wrap(source);

  // A failure a retry may clear: no reason was named.
  reply = relayReply(502, undefined);
  assert.deepEqual(JSON.parse((await provider.execute("web_search", {}, run("transient"))).content),
    { status: "unavailable", untrustedSources: [] });
  // A reason the relay never sends.
  reply = relayReply(502, "something-else");
  assert.deepEqual(JSON.parse((await provider.execute("web_search", {}, run("unnamed"))).content),
    { status: "unavailable", untrustedSources: [] });
  // Some queries of the call succeeded, so the search answered.
  reply = relayReply(200, "provider_refused");
  const answered = await provider.execute("web_search", {}, run("answered"));
  assert.deepEqual(JSON.parse(answered.content), { status: "ok", untrustedSources: [{ title: "hit" }] });
  assert.equal(answered.kept, "field");
  // Another tool's reply is not touched.
  const page = await provider.execute("fetch_webpage", {}, run("page"));
  assert.deepEqual(JSON.parse(page.content), { status: "ok", untrustedPage: { text: "page" } });
  assert.equal(source.executions(), 4);
});

test("searchFeedback answers a refused run's later searches without asking the provider", async () => {
  let requests = 0;
  const source = searchPlugin(async () => { requests += 1; return relayReply(502, "provider_refused"); });
  const provider = wrap(source);

  const first = await provider.execute("web_search", { queries: ["a"] }, run("latched"));
  assert.equal(JSON.parse(first.content).reason, "provider_refused");
  assert.equal(first.kept, "field");
  assert.equal(requests, 1);

  const second = JSON.parse((await provider.execute("web_search", { queries: ["other words"] }, run("latched"))).content);
  assert.equal(second.reason, "provider_refused");
  assert.equal(requests, 1);

  // Another run starts clean.
  const other = JSON.parse((await provider.execute("web_search", { queries: ["a"] }, run("other"))).content);
  assert.equal(other.reason, "provider_refused");
  assert.equal(requests, 2);
});

test("noteRelayFailure is harmless outside a search call and for a reply without the header", async () => {
  const plain = new Response("{}");
  assert.equal(noteRelayFailure(plain), plain);
  const source = searchPlugin(() => relayReply(502, "provider_refused"));
  const provider = wrap(source);
  // No run id: the reply still carries the reason, and nothing is remembered for later calls.
  const unnamed = JSON.parse((await provider.execute("web_search", {}, {})).content);
  assert.equal(unnamed.reason, "provider_refused");
  assert.equal(noteRelayFailure(relayReply(502, "provider_refused")).status, 502);
});
