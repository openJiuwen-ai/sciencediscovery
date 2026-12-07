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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { WebSettingsDetails } from "@sciencediscovery/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createWebSettingsDraft, WebSettingsEditor, webSettingsRequest } from "../src/WebSettingsEditor.js";

const settings = {
  deepseekEnabled: false,
  fetchCacheTtlSeconds: 86_400,
  fetchProvider: "jina",
  freeSearchEngines: { bing: true, "brave-html": false, duckduckgo: true, keenable: false },
  paidSearchProviders: ["tavily", "exa", "brave"],
  providers: [
    { hasApiKey: true, provider: "jina" },
    { hasApiKey: true, provider: "tavily" },
    { hasApiKey: false, provider: "exa" },
    { hasApiKey: false, provider: "brave" },
  ],
  proxyPolicy: "proxy:corporate",
  searchCacheTtlSeconds: 3_600,
} satisfies WebSettingsDetails;

test("renders the search tiers in attempt order with write-only credentials", () => {
  const html = renderToStaticMarkup(createElement(WebSettingsEditor, {
    draft: createWebSettingsDraft(settings),
    onChange: () => undefined,
    settings,
  }));

  // Search is one aggregated capability now: no provider picker, no DDGS name.
  assert.doesNotMatch(html, /DDGS|Search provider|Search fallback/);
  assert.match(html, /Paid search providers \(tried first\)/);
  assert.match(html, /Free search engines \(no API key\)/);
  assert.match(html, /Tavily · key saved/);
  assert.match(html, /Exa · no key/);
  assert.match(html, /A provider without a saved API key is skipped/);
  assert.match(html, /Keyed paid providers are tried first/);
  assert.match(html, /A switched-off engine is never requested/);
  assert.match(html, /WebSearch proxy selection is managed in Network and proxy/);
  assert.doesNotMatch(html, /Web proxy|Inherit global default|Corporate proxy/);
  assert.match(html, /Jina API key/);
  assert.match(html, /Saved · enter a new key to replace it/);
  assert.doesNotMatch(html, /proxy-user|jina-secret/);
});

test("free engine switches reflect the stored per-engine state", () => {
  const html = renderToStaticMarkup(createElement(WebSettingsEditor, {
    draft: createWebSettingsDraft(settings),
    onChange: () => undefined,
    settings,
  }));

  // The four free engines follow the paid switches: keenable and brave-html are off in the fixture.
  const checkboxes = [...html.matchAll(/<input type="checkbox"([^>]*)\/?>/g)].map((match) => match[1] ?? "");
  assert.equal(checkboxes.length, 9);
  assert.deepEqual(
    checkboxes.slice(4, 8).map((attributes) => attributes.includes("checked")),
    [false, true, true, false],
  );
});

test("a product-owned Web backend selects the native matrix even when JiuwenSwarm runs the agent", () => {
  const owned = { ...settings, backend: "jiuwenswarm" as const, webBackend: "native" as const };
  const html = renderToStaticMarkup(createElement(WebSettingsEditor, {
    draft: createWebSettingsDraft(owned),
    onChange: () => undefined,
    settings: owned,
  }));
  assert.doesNotMatch(html, /not used by the JiuwenSwarm backend/);
  const checkboxes = [...html.matchAll(/<input type="checkbox"([^>]*)\/?>/g)].map((match) => match[1] ?? "");
  assert.equal(checkboxes.length, 9, "four paid providers, four free engines and the DeepSeek opt-in");
  assert.match(html, /Tavily/);
});

test("the update request carries both tiers so a cleared selection is not silently kept", () => {
  const draft = createWebSettingsDraft(settings);
  const request = webSettingsRequest({
    ...draft,
    values: { ...draft.values, freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: true }, paidSearchProviders: [] },
  });

  assert.deepEqual(request.paidSearchProviders, []);
  assert.deepEqual(request.freeSearchEngines, { bing: false, "brave-html": false, duckduckgo: true });
});

test("builds one deferred update request from provider and credential drafts", () => {
  const draft = createWebSettingsDraft(settings);
  const request = webSettingsRequest({
    ...draft,
    keys: { ...draft.keys, exa: "  exa-secret  " },
    remove: new Set(["jina"]),
  });

  assert.equal(request.proxyPolicy, "proxy:corporate");
  assert.deepEqual(request.providerApiKeys, { exa: "exa-secret", jina: null });
});

test("on the JiuwenSwarm backend the page asks for JiuwenSwarm's keys and marks what it does not use", () => {
  const jw = { ...settings, backend: "jiuwenswarm" as const, providers: [...settings.providers, { hasApiKey: true, provider: "bocha" as const }] };
  const html = renderToStaticMarkup(createElement(WebSettingsEditor, { draft: createWebSettingsDraft(jw), onChange: () => undefined, settings: jw }));
  assert.match(html, /web search and page fetching are JiuwenSwarm&#x27;s own/);
  for (const name of ["Bocha", "Perplexity", "Serper", "Jina"]) assert.match(html, new RegExp(`${name} API key`));
  for (const name of ["Tavily", "Exa", "Brave"]) assert.doesNotMatch(html, new RegExp(`${name} API key`));
  assert.doesNotMatch(html, /Paid search providers \(tried first\)/, "no choice of our paid providers");
  assert.match(html, /Brave \(free\) · not used by the JiuwenSwarm backend/);
  assert.doesNotMatch(html, /DuckDuckGo · not used/);
});

test("a key for JiuwenSwarm's paid search is sent like any other", () => {
  const draft = createWebSettingsDraft(settings);
  const request = webSettingsRequest({ ...draft, keys: { ...draft.keys, bocha: " b-key " } });
  assert.deepEqual(request.providerApiKeys, { bocha: "b-key" });
});
