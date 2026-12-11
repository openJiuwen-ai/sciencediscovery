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


import type { ConnectorManifest, McpSourceStatus } from "@sciencediscovery/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { ConnectorPicker as McpPicker } from "@sciencediscovery/mcp/web";
import type { ApiClient } from "../src/api.js";
import { PluginWebHost } from "../src/plugins/host.js";

import { ConnectorPicker, connectorName } from "../src/composer/ConnectorPicker.js";

const connectors = [
  { id: "pubmed", publisher: "NCBI", termsUrl: "https://www.ncbi.nlm.nih.gov/home/about/policies/" } as ConnectorManifest,
  { id: "uniprot", publisher: "UniProt Consortium", termsUrl: "https://www.uniprot.org/help/license" } as ConnectorManifest,
];

test("scoped connector overrides filter every source and refresh through the host subscription", async (context) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setInterval, clearInterval } });
  context.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  let plugins: Record<string, { enabled: boolean }> = { "connector.pubmed": { enabled: false } };
  let notify: () => void = () => undefined;
  const client = {
    getPluginComposition: async () => ({ settings: { effective: { plugins } } }),
    subscribePlugins: async (_scope: unknown, listener: () => void) => { notify = listener; },
  } as unknown as ApiClient;
  let view: ReactTestRenderer;
  await act(async () => {
    view = create(createElement(PluginWebHost, { client, projectId: "project", children:
      createElement(ConnectorPicker, { connectors, enabledIds: ["pubmed", "uniprot"], specialistIds: ["pubmed"], sourceStatuses: { pubmed: sourceStatus() }, onToggle: () => undefined }) }));
  });
  try {
    const visibleIds = () => view.root.findByType(McpPicker).props.connectors.map((item: ConnectorManifest) => item.id);
    assert.deepEqual(visibleIds(), ["uniprot"]);
    assert.equal(view.root.findByType("button").props["aria-label"], "Data connectors: 1 of 1 enabled");
    plugins = { "connector.uniprot": { enabled: false } };
    await act(async () => notify());
    assert.deepEqual(visibleIds(), ["pubmed"]);
    plugins = {};
    await act(async () => notify());
    assert.deepEqual(visibleIds(), ["pubmed", "uniprot"]);
    plugins = { mcp: { enabled: false } };
    await act(async () => notify());
    assert.equal(view.root.findAllByType(McpPicker).length, 0);
  } finally { await act(async () => view.unmount()); }
});

test("maps connector ids to display names", () => {
  assert.equal(connectorName("pubmed"), "PubMed");
  assert.equal(connectorName("europe-pmc"), "Europe PMC");
});

test("shows the enabled count on the trigger with a hover summary", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors,
    enabledIds: ["pubmed"],
    onToggle: () => undefined,
  }));
  assert.match(markup, /aria-label="Data connectors: 1 of 2 enabled"/);
  assert.match(markup, /title="Data connectors: 1 of 2 enabled"/);
  assert.match(markup, /connector-picker-trigger has-enabled/);
  assert.match(markup, /<span class="connector-picker-count">1<\/span>/);
  assert.doesNotMatch(markup, /connector-picker-popover/);
});

test("lists every connector with its checked state and policy link when open", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors,
    defaultOpen: true,
    enabledIds: ["pubmed"],
    onToggle: () => undefined,
  }));
  assert.match(markup, /connector-picker-popover/);
  assert.match(markup, /<strong>PubMed<\/strong>/);
  assert.match(markup, /<strong>UniProt<\/strong>/);
  const checked = markup.match(/checked=""/g) ?? [];
  assert.equal(checked.length, 1);
  assert.match(markup, /href="https:\/\/www\.uniprot\.org\/help\/license"/);
  assert.match(markup, /aria-label="UniProt provider policy"/);
});

test("disables the checkboxes but keeps the list readable while a run is active", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors,
    defaultOpen: true,
    disabled: true,
    enabledIds: [],
    onToggle: () => undefined,
  }));
  assert.match(markup, /connector-picker-popover/);
  const disabled = markup.match(/disabled/g) ?? [];
  assert.equal(disabled.length, 2);
});

const sourceStatus = (overrides: Partial<McpSourceStatus> = {}): McpSourceStatus => ({
  availableTools: [], error: "biomed disconnected", lastCheckedAt: "now",
  missingTools: ["search", "download"], sourceId: "pubmed", status: "unavailable", ...overrides,
});

for (const state of ["unavailable", "degraded"] as const) {
  test(`selected ${state} connector explains catalog errors and omitted tools`, () => {
    const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
      connectors, defaultOpen: true, enabledIds: ["pubmed"], onToggle: () => undefined,
      sourceStatuses: { pubmed: sourceStatus({ status: state, availableTools: state === "degraded" ? ["search"] : [], missingTools: ["download"] }) },
    }));
    assert.match(markup, state === "degraded" ? /Some MCP tools unavailable/ : /MCP unavailable/);
    assert.match(markup, /biomed disconnected/);
    assert.match(markup, /Omitted tools: download/);
    assert.equal((markup.match(/checked=""/g) ?? []).length, 1);
  });
}

for (const state of ["ready", "unselected", "web"] as const) {
  test(`${state} connector has no catalog warning`, () => {
    const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
      connectors: state === "web" ? [{ id: "web", publisher: "Web" } as ConnectorManifest] : connectors,
      defaultOpen: true, enabledIds: state === "unselected" ? [] : [state === "web" ? "web" : "pubmed"],
      onToggle: () => undefined,
      sourceStatuses: { pubmed: state === "unselected" ? sourceStatus() : sourceStatus({ status: "ready", availableTools: ["search"], missingTools: [], error: undefined }) },
    }));
    assert.doesNotMatch(markup, /connector-picker-status/);
  });
}

test("Specialist sources are checked with readiness, explained and cannot be deselected independently", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: [], specialistIds: ["pubmed"], onToggle: () => undefined,
    sourceStatuses: { pubmed: sourceStatus() },
  }));
  assert.match(markup, /Included by the selected Specialist/);
  assert.match(markup, /biomed disconnected/);
  assert.match(markup, /disabled=""[^>]*checked=""/);
  assert.match(markup, /1 of 2 enabled/);
});

test("a specific Specialist reports only its own sources and marks the Session's rows as not applied", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: ["pubmed"], specialistIds: ["uniprot"], specialistAccess: "specific", onToggle: () => undefined,
  }));
  const rows = markup.match(/<li>[\s\S]*?<\/li>/g) ?? [];
  const row = (name: string) => rows.find((item) => item.includes(`<strong>${name}</strong>`)) ?? "";
  // The run replaces the Session's set, so the count and the checked box must
  // be the Specialist's list alone. Showing the union would tick PubMed, and a
  // user could then enable a source that the next run ignores.
  assert.match(markup, /1 of 2 enabled/);
  assert.match(markup, /role="note"/);
  assert.match(markup, /replaces the Session/);
  assert.match(row("UniProt"), /checked=""/);
  assert.match(row("UniProt"), /Included by the selected Specialist/);
  assert.doesNotMatch(row("PubMed"), /checked=""/);
  assert.match(row("PubMed"), /Not applied: this Specialist replaces/);
  assert.match(row("PubMed"), /disabled=""/);
});

test("an all-access Specialist keeps the Session's selection additive and editable", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: ["pubmed"], specialistIds: ["uniprot"], specialistAccess: "all", onToggle: () => undefined,
  }));
  const rows = markup.match(/<li>[\s\S]*?<\/li>/g) ?? [];
  const row = (name: string) => rows.find((item) => item.includes(`<strong>${name}</strong>`)) ?? "";
  assert.match(markup, /2 of 2 enabled/);
  assert.doesNotMatch(markup, /Not applied/);
  assert.doesNotMatch(markup, /role="note"/);
  assert.match(row("PubMed"), /checked=""/);
  assert.doesNotMatch(row("PubMed"), /disabled=""/);
  assert.match(row("UniProt"), /checked=""/);
});

test("missing discovery data is visible rather than implying ready", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: ["pubmed"], onToggle: () => undefined,
  }));
  assert.match(markup, /MCP readiness not checked/);
  assert.doesNotMatch(markup, /No tools injected/);
});

test("catalog reload stays available during a run and refresh failures are visible", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, disabled: true, enabledIds: ["pubmed"], onToggle: () => undefined,
    sourceStatuses: { pubmed: sourceStatus() }, onReload: () => undefined, refreshError: "catalog offline",
  }));
  assert.match(markup, /MCP unavailable/);
  assert.match(markup, /role="alert">Could not check MCP readiness: catalog offline/);
  assert.match(markup, /<button type="button">Reload MCP catalog<\/button>/);
});

test("ready source without discovered tools reports no tools without claiming server unavailability", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: ["pubmed"], onToggle: () => undefined,
    sourceStatuses: { pubmed: sourceStatus({ status: "ready", availableTools: [], missingTools: [], error: undefined }) },
  }));
  assert.match(markup, /No MCP tools discovered/);
  assert.doesNotMatch(markup, /MCP unavailable|tool list unavailable until discovery succeeds/);
});

test("busy catalog disables reload, while an undiscovered source explains its unknown tool list", async (context) => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {configurable: true, value: {addEventListener() {}, removeEventListener() {}}});
  context.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let reloaded = 0;
  let view!: ReactTestRenderer;
  await act(async () => {view = create(createElement(ConnectorPicker, {
    connectors, defaultOpen: true, enabledIds: ["pubmed"], onToggle: () => undefined,
    sourceStatuses: {pubmed: sourceStatus({missingTools: [], error: undefined})},
    refreshing: true, onReload: () => {reloaded++;},
  }));});
  try {
    const text = JSON.stringify(view.toJSON());
    assert.match(text, /Checking MCP readiness/);
    assert.match(text, /No tools injected; tool list unavailable until discovery succeeds/);
    assert.doesNotMatch(text, /Omitted tools:/);
    const button = view.root.findAllByType("button").find(item => item.props.disabled === true);
    assert.ok(button, "busy reload must be disabled");
    await act(async () => view.update(createElement(ConnectorPicker, {
      connectors, defaultOpen: true, enabledIds: ["pubmed"], onToggle: () => undefined,
      sourceStatuses: {pubmed: sourceStatus()}, refreshing: false, onReload: () => {reloaded++;},
    })));
    const reload = view.root.findAllByType("button").find(item => item.children.includes("Reload MCP catalog"));
    assert.ok(reload);
    assert.equal(reload.props.disabled, false);
    await act(async () => reload.props.onClick());
    assert.equal(reloaded, 1);
  } finally {await act(async () => view.unmount());}
});

const customServer = { displayName: "Lab inventory", id: "custom-0123456789ab", publisher: "Lab inventory" } as ConnectorManifest;
const webAccess = { displayName: "Web", id: "web", publisher: "ScienceDiscovery" } as ConnectorManifest;

test("data sources, Web access and custom MCP servers are separate groups, each checked on its own", async (context) => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors: [...connectors, customServer, webAccess], defaultOpen: true, enabledIds: ["web"], onToggle: () => undefined,
  }));
  assert.deepEqual([...markup.matchAll(/connector-picker-group-label">([^<]+)</g)].map((match) => match[1]),
    ["Data sources", "Web access", "Custom MCP"]);
  // A custom server is listed under the name the user gave it, not its generated id.
  assert.match(markup, /<strong>Lab inventory<\/strong>/);
  assert.doesNotMatch(markup, /custom-0123456789ab/);
  assert.equal((markup.match(/checked=""/g) ?? []).length, 1);

  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {configurable: true, value: {addEventListener() {}, removeEventListener() {}}});
  context.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const toggled: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {view = create(createElement(ConnectorPicker, {
    connectors: [...connectors, customServer, webAccess], defaultOpen: true, enabledIds: ["web"], onToggle: (id) => {toggled.push(id);},
  }));});
  try {
    for (const box of view.root.findAllByProps({ type: "checkbox" })) await act(async () => box.props.onChange());
    assert.deepEqual(toggled, ["pubmed", "uniprot", "web", "custom-0123456789ab"]);
  } finally {await act(async () => view.unmount());}
});

test("a recorded provider outage is shown beside a ready connector", async () => {
  // Readiness used to be configuration-only, so a connector whose every call
  // was failing still read `ready` (#1081). The picker reports the recorded
  // outage and leaves the status — and therefore the gate — alone.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener: () => {}, removeEventListener: () => {} } });
  let view: ReactTestRenderer | undefined;
  try {
    const status: McpSourceStatus = {
      availableTools: ["search"], lastCheckedAt: "2026-11-11T12:00:00.000Z", missingTools: [], sourceId: "pubmed", status: "ready",
      lastOutage: { at: "2026-11-11T12:00:00.000Z", code: "ENDPOINT_UNAVAILABLE", sourceId: "pubmed", toolId: "search" },
    };
    const t = ((key: string, variables?: Record<string, string | number>) => key === "connectors.lastOutage" ? `outage ${variables?.code}` : key) as never;
    await act(async () => { view = create(createElement(McpPicker, { connectors, enabledIds: ["pubmed"], icons: { database: null, external: null }, onToggle: () => {}, sourceStatuses: { pubmed: status }, t })); });
    await act(async () => { view!.root.findAllByType("button")[0]!.props.onClick(); });
    assert.equal(status.status, "ready", "the outage never rewrites the readiness status");
    assert.match(JSON.stringify(view!.toJSON()), /outage ENDPOINT_UNAVAILABLE/);
  } finally {
    await act(async () => { view?.unmount(); });
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
test("shows an unavailable Wiki reason and prevents enabling it", () => {
  const markup = renderToStaticMarkup(createElement(ConnectorPicker, {
    connectors: [{ id: "llm-wiki", displayName: "LLM Wiki", publisher: "Local knowledge base owner", termsUrl: "http://127.0.0.1:8100" } as ConnectorManifest],
    sourceStatuses: { "llm-wiki": { sourceId: "llm-wiki", status: "misconfigured", error: "Set Wiki URL", availableTools: [], missingTools: ["search"], lastCheckedAt: "2026-01-01T00:00:00Z" } },
    defaultOpen: true, enabledIds: [], onToggle: () => undefined,
  }));
  assert.match(markup, /Not configured: Set Wiki URL/);
  assert.match(markup, /disabled/);
  assert.doesNotMatch(markup, /href="http:\/\/127\.0\.0\.1:8100"/);
});
