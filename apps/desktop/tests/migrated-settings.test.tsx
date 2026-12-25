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

import React from "react";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiClient } from "../src/api/client.js";
import { runnerEnvironmentApi } from "../src/api/settings.js";
import type { Environment, ProxySettingsDetails, ScientificEnvironmentSetup, SystemQuotaSettings, RunnerTarget, UpdateWebSettingsRequest, WebKeyProvider, WebSettingsDetails } from "../src/api/types.js";
import type { ConfirmRequest } from "../src/app/use-workspace.js";
import { setLanguage, TEXT } from "../src/text.js";
import { QuotaSettings } from "../src/views/settings/QuotaSettings.js";
import { WebSearchSettings } from "../src/views/settings/WebSearchSettings.js";
import { EnvironmentSources, RunnerEnvironmentPane } from "../src/views/settings/EnvironmentSettings.js";
import { RuntimeSettings } from "../src/views/settings/RuntimeSettings.js";
import { ListSelect } from "../src/views/settings/ListSelect.js";
import { ProxySettings } from "../src/views/settings/ProxySettings.js";
import { MemorySettings } from "../src/views/settings/system/MemorySettings.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
// Proxy component tests use only the in-memory renderer and are platform independent.
const { test: proxyTest } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { addEventListener() {}, documentElement: { lang: "" }, removeEventListener() {} } });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

type Call = { path: string; method: string; body: unknown };
class Client extends ApiClient {
  calls: Call[] = [];
  constructor(readonly handle: (call: Call) => unknown | Promise<unknown>) { super(""); }
  override async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const call = { path, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) as unknown : undefined };
    this.calls.push(call);
    // The environment pane reads the global external default alongside the
    // Runner catalog; no existing case is about that value.
    if (path === "/api/environments/default") return { environmentId: null } as T;
    return await this.handle(call) as T;
  }
}
const markup = (view: ReactTestRenderer) => JSON.stringify(view.toJSON());
const writes = (client: Client) => client.calls.filter(call => call.method !== "GET");
const noConfirm = () => {};
function handler(node: ReactTestInstance, event: string, ...args: unknown[]) {
  const fn = node.props[event]; assert.ok(typeof fn === "function"); return fn(...args);
}
function button(view: ReactTestRenderer, label: string) {
  const node = view.root.findAllByType("button").find(item => item.children.includes(label)
    || item.children.some(child => typeof child !== "string" && child.type === "strong" && child.children.includes(label)));
  assert.ok(node, `Missing button: ${label}`); return node;
}
function cardLabel(view: ReactTestRenderer, name: string): string {
  const card = view.root.findAllByType("button").find(node => node.findAllByType("strong").some(strong => strong.children.includes(name)));
  assert.ok(card, `Missing card: ${name}`);
  const small = card.findAllByType("small")[0];
  assert.ok(small, `Missing card label: ${name}`);
  return small.children.map(child => typeof child === "string" ? child : "").join("");
}

async function mount(element: React.ReactElement): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(element); }); assert.ok(view); return view;
}
async function close(view: ReactTestRenderer) { await act(async () => view.unmount()); }
/** The visible option texts of one select, in rendered order.
 *
 *  The settings pages draw two different controls: most use the app's
 *  ListSelect (options are props), while a few legacy call sites still use the
 *  shared native <select> (options are <option> children). A helper that reads
 *  only one of them silently returns undefined for the other's cases. */
function optionLabels(view: ReactTestRenderer, label: string): string[] | undefined {
  const custom = view.root.findAllByType(ListSelect).find(node => node.props.label === label);
  if (custom) return custom.props.choices.map((choice: { label: string }) => choice.label);
  const native = view.root.findAll(node => node.props["aria-label"] === label);
  for (const select of native) {
    const options = select.findAllByType("option");
    if (options.length) return options.map(node => node.children.join(""));
  }
  return undefined;
}
function rowTitles(view: ReactTestRenderer) {
  return view.root.findAllByType("strong").map(node => node.children.join(""));
}
const quotas: SystemQuotaSettings = { maxConcurrentSubagents: 4, runnerMaxCpuCores: 0, runnerCpuCoreIds: [], runnerMaxOutputBytes: 1024 ** 3, runnerMaxWorkspaceBytes: 10 * 1024 ** 3, uploadMaxFileBytes: 1024 ** 3, uploadMaxRequestBytes: 10 * 1024 ** 3 };
function web(): WebSettingsDetails { return {
  backend: "jiuwenswarm", deepseekEnabled: false, fetchProvider: "jina", searchCacheTtlSeconds: 789, fetchCacheTtlSeconds: 456,
  freeSearchEngines: { bing: true, duckduckgo: true, "brave-html": false, keenable: false }, paidSearchProviders: ["exa", "deepseek"],
  proxyPolicy: "inherit", providers: [{ provider: "jina", hasApiKey: true }],
}; }
/** The product Web matrix under JiuwenSwarm: `webBackend` is native while the executor stays JiuwenSwarm. */
function nativeWeb(overrides: Partial<WebSettingsDetails> = {}): WebSettingsDetails { return {
  backend: "jiuwenswarm", webBackend: "native", deepseekEnabled: false, fetchProvider: "jina",
  searchCacheTtlSeconds: 789, fetchCacheTtlSeconds: 456,
  freeSearchEngines: { bing: true, duckduckgo: true, "brave-html": true, keenable: true },
  paidSearchProviders: ["tavily", "deepseek"], proxyPolicy: "inherit",
  providers: [{ provider: "jina", hasApiKey: true }, { provider: "tavily", hasApiKey: true }, { provider: "exa", hasApiKey: true }, { provider: "deepseek", hasApiKey: true }],
  ...overrides,
}; }
const setup: ScientificEnvironmentSetup = {
  state: "ready", phase: "complete", allowedChannels: [], completedAt: null, components: {
    conda: { action: null, completedAt: null, error: null, message: "Ready", phase: "complete", startedAt: null, state: "ready", updatedAt: "" },
    micromamba: { action: null, completedAt: null, error: null, message: "Ready", phase: "complete", startedAt: null, state: "ready", updatedAt: "" },
  }, error: null, managedProvisioner: true, message: "Ready", networkPolicy: "allowed-channels", provisioner: "micromamba",
  provisionerVersion: "2", startedAt: null, starterPackages: { python: ["numpy"], r: [] }, updatedAt: "",
};
function runner(id: string, name = id, connected = true): RunnerTarget {
  return { id, runnerName: name, alias: name, connectionKind: "ssh", location: id === "local" ? "local" : "remote",
    createdAt: "", updatedAt: "", runnerCommand: "runner", status: "ready", capabilities: { platform: "Linux", conda: false, containerRuntimes: [], cpuCores: 4,
      cuda: null, gpu: null, modules: false, memoryBytes: 1024, nodeVersion: null, probedAt: "",
      runnerCommandAvailable: true, scratchPaths: [], slurm: false },
    runnerStatus: { hostId: id, state: connected ? "ready" : "disconnected" } };
}
const environment = (name: string): Environment => ({ id: name, name, kind: "task", language: "python", currentRevisionId: "rev", createdAt: "", updatedAt: "" });
function proxy(): ProxySettingsDetails { return { defaultPolicy: "none", noProxy: "localhost", servers: [
  { id: "environment", kind: "environment", name: "Environment variables", hasUrl: false, createdAt: "", updatedAt: "" },
  { id: "custom", kind: "custom_url", name: "Custom", hasUrl: true, url: `http://user:${randomUUID()}@proxy.example.test:8080`, createdAt: "", updatedAt: "" },
] }; }
function proxyClient(settings = proxy()) { return new Client(call => {
  if (call.path === "/api/proxy/settings") return settings;
  if (call.path === "/api/web/settings") return web();
  if (call.path === "/api/mcp/sources") return [];
  if (call.path === "/api/mcp/proxy-policies") return { policies: {} };
  return {};
}); }
/** A proxy registry whose built-in record has been renamed or re-kinded, which
 *  the settings UI must show as stored instead of as the seeded default. */
function proxyVariant(name: string, kind: ProxySettingsDetails["servers"][number]["kind"]) {
  const settings = proxy();
  const seeded = settings.servers[0]; assert.ok(seeded);
  settings.servers[0] = { ...seeded, kind, name };
  return settings;
}
/** What the proxy pane renders: default-policy option texts, server row titles
 *  and whether merely displaying them wrote anything back. */
async function proxyLabels(settings: ProxySettingsDetails) {
  const client = proxyClient(settings);
  const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  try {
    return {
      labels: optionLabels(view, TEXT.settings.system.proxies.default),
      titles: rowTitles(view),
      writes: writes(client).length,
    };
  } finally { await close(view); }
}

test("quota edits keep empty input local, preserve other fields and notify upload preflight", async () => {
  let current = { ...quotas }; const saved: SystemQuotaSettings[] = [];
  const client = new Client(call => { if (call.method === "PUT") current = call.body as SystemQuotaSettings; return current; });
  const view = await mount(<QuotaSettings client={client} onSaved={value => saved.push(value)} />);
  try {
    const label = TEXT.settings.system.quotas.uploadFile;
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: "" } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
    assert.equal(writes(client).length, 0); assert.match(markup(view), new RegExp(TEXT.settings.system.migrated.common.invalidNumber));
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: "1.5" } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
    assert.deepEqual(writes(client)[0]?.body, { ...quotas, uploadMaxFileBytes: 1_500_000_000 });
    assert.equal(saved[0]?.uploadMaxFileBytes, 1_500_000_000);
    const unlimited = `${label} · ${TEXT.settings.system.timeouts.unlimited}`;
    await act(async () => { handler(view.root.findByProps({ role: "switch", "aria-label": unlimited }), "onClick"); });
    assert.equal(saved[1]?.uploadMaxFileBytes, 0);
  } finally { await close(view); }
});

test("Runner CPU quota supports unlimited, count and core ID modes with capacity hints", async () => {
  let current: SystemQuotaSettings = { ...quotas, runnerMaxCpuCores: 0, runnerCpuCoreIds: [] };
  const saved: SystemQuotaSettings[] = [];
  const runner = {
    id: "local",
    location: "local",
    runnerStatus: {
      hostId: "local",
      state: "ready",
      resources: {
        capturedAt: "",
        cpuCores: 8,
        availableCpuCores: 6,
        allowedCpuIds: [0, 1, 2, 4, 5, 6],
        loadAverage1m: 0,
        memoryFreeBytes: 1,
        memoryTotalBytes: 2,
        uptimeSeconds: 1,
        workspaceDisk: null,
      },
    },
  } as unknown as RunnerTarget;
  const client = new Client(call => {
    if (call.path === "/api/runners") return [runner];
    if (call.method === "PUT") current = call.body as SystemQuotaSettings;
    return current;
  });
  const view = await mount(<QuotaSettings client={client} onSaved={value => saved.push(value)} />);
  try {
    const text = TEXT.settings.system.quotas;
    assert.ok(markup(view).includes(text.cpuCapacity(8, 6, "0-2,4-6")));
    const mode = () => view.root.findByProps({ "aria-label": text.cpuMode });
    await act(async () => { handler(mode(), "onChange", { target: { value: "count" } }); });
    assert.deepEqual(writes(client)[0]?.body, { ...quotas, runnerMaxCpuCores: 1, runnerCpuCoreIds: [] });
    const countInput = () => view.root.findByProps({ "aria-label": text.cpuTitle });
    await act(async () => { handler(countInput(), "onChange", { target: { value: "2" } }); });
    await act(async () => { handler(countInput(), "onBlur"); });
    assert.equal(saved.at(-1)?.runnerMaxCpuCores, 2);
    assert.deepEqual(saved.at(-1)?.runnerCpuCoreIds, []);

    await act(async () => { handler(mode(), "onChange", { target: { value: "list" } }); });
    const listInput = () => view.root.findByProps({ "aria-label": text.cpuListLabel });
    await act(async () => { handler(listInput(), "onChange", { target: { value: "0-1,4" } }); });
    await act(async () => { handler(listInput(), "onBlur"); });
    assert.equal(saved.at(-1)?.runnerMaxCpuCores, 0);
    assert.deepEqual(saved.at(-1)?.runnerCpuCoreIds, [0, 1, 4]);

    const writeCount = writes(client).length;
    await act(async () => { handler(listInput(), "onChange", { target: { value: "bad" } }); });
    await act(async () => { handler(listInput(), "onBlur"); });
    assert.equal(writes(client).length, writeCount);
    assert.ok(markup(view).includes(text.cpuInvalidList));

    await act(async () => { handler(mode(), "onChange", { target: { value: "unlimited" } }); });
    assert.equal(saved.at(-1)?.runnerMaxCpuCores, 0);
    assert.deepEqual(saved.at(-1)?.runnerCpuCoreIds, []);
  } finally { await close(view); }
});

test("Runner CPU save surfaces the server capacity error", async () => {
  const current: SystemQuotaSettings = { ...quotas, runnerMaxCpuCores: 0, runnerCpuCoreIds: [] };
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.method === "PUT") throw new Error("runnerMaxCpuCores cannot exceed the Runner's 6 available cores");
    return current;
  });
  const view = await mount(<QuotaSettings client={client} onSaved={() => assert.fail("failed save must not notify")} />);
  try {
    const text = TEXT.settings.system.quotas;
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.cpuMode }), "onChange", { target: { value: "count" } }); });
    assert.match(markup(view), /cannot exceed the Runner's 6 available cores/);
    assert.equal(current.runnerMaxCpuCores, 0);
  } finally { await close(view); }
});

test("#2401 keeps each quota and its unlimited toggle in one opted-in panel row", async () => {
  // The page's change is the three `is-row-panel` opt-ins plus keeping the
  // unlimited toggle inside the quota's own control slot with the wrapper kept
  // as a `<label>`. Counting classes cannot see a toggle that moved to a
  // sibling of the slot, so this walks from the toggle to its ancestors instead
  // — the previous attempt failed because `control.parent` was the `Switch`
  // component, not because walking the tree is unusable.
  const client = new Client(() => ({ ...quotas }));
  const view = await mount(<QuotaSettings client={client} onSaved={() => {}} />);
  try {
    const rendered = markup(view);
    assert.equal((rendered.match(/is-row-panel/gu) ?? []).length, 3,
      "a quota group stopped opting into the shared row panel");
    const byClass = (needle: string) => (node: ReactTestInstance) =>
      typeof node.props?.className === "string" && node.props.className.includes(needle);
    const toggles = view.root.findAll(byClass("settings-toggle-line"));
    assert.equal(toggles.length, 4, "a quota lost its unlimited toggle wrapper");
    for (const toggle of toggles) {
      assert.equal(toggle.type, "label",
        "the unlimited text is no longer a label, so clicking it stops toggling the switch");
      assert.equal(toggle.findAll((node) => node.props?.role === "switch").length, 1,
        "the switch left the unlimited label");
      const slot = toggle.parent;
      assert.ok(slot !== null && byClass("row-inline-control")(slot),
        "the unlimited toggle left the quota row's control slot");
    }
  } finally { await close(view); }
});
test("quota GB values use two decimals without rounding stored bytes on an untouched blur", async () => {
  let current = { ...quotas };
  const client = new Client(call => { if (call.method === "PUT") current = call.body as SystemQuotaSettings; return current; });
  const view = await mount(<QuotaSettings client={client} onSaved={() => {}} />);
  try {
    const text = TEXT.settings.system.quotas;
    const input = () => view.root.findByProps({ "aria-label": text.uploadFile });
    assert.equal(input().props.value, "1.07");
    assert.equal(input().props.step, 0.01);
    assert.equal(view.root.findByProps({ "aria-label": text.workspace }).props.value, "10.74");
    assert.equal(view.root.findByProps({ "aria-label": text.subagents }).props.value, "4");
    await act(async () => { handler(input(), "onBlur"); });
    assert.equal(writes(client).length, 0);
    assert.equal(current.uploadMaxFileBytes, 1024 ** 3);
    await act(async () => { handler(input(), "onChange", { target: { value: "1.23456789" } }); });
    await act(async () => { handler(input(), "onBlur"); });
    assert.equal(current.uploadMaxFileBytes, 1_230_000_000);
    assert.equal(input().props.value, "1.23");
    await act(async () => { handler(input(), "onBlur"); });
    assert.equal(writes(client).length, 1);
  } finally { await close(view); }
});

test("quota failures keep the confirmed value and reject invalid concurrency", async () => {
  const client = new Client(call => { if (call.method === "PUT") throw new Error("quota write refused"); return quotas; });
  const view = await mount(<QuotaSettings client={client} onSaved={() => assert.fail("failed save must not update upload limits")} />);
  try {
    const label = TEXT.settings.system.quotas.subagents;
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: "11" } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
    assert.equal(writes(client).length, 0);
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: "3" } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
    assert.match(markup(view), /quota write refused/);
  } finally { await close(view); }
});

test("the quota page paints every explanation under its title and drops the exclamation marks", async () => {
  const pairs = async () => {
    const client = new Client(() => ({ ...quotas }));
    const view = await mount(<QuotaSettings client={client} onSaved={() => {}} />);
    try {
      const marks = view.root.findAll((node) => typeof node.props?.className === "string"
        && node.props.className.split(/\s+/u).includes("row-hint-affordance"));
      assert.equal(marks.length, 0, "a quota hint is still hidden behind an exclamation mark");
      const rows = view.root.findAll((node) => typeof node.props?.className === "string"
        && node.props.className.split(/\s+/u).includes("row-title"));
      assert.equal(rows.length, 6, "the quota page no longer renders six titled rows");
      return rows.map((row) => [row.findByType("strong").children.join(""), row.findByType("small").children.join("")]);
    } finally { await close(view); }
  };
  const expected = (text: typeof TEXT.settings.system.quotas) => [
    [text.subagents, text.subagentsHint],
    [text.cpuTitle, text.cpuHint],
    [text.workspace, text.workspaceHint],
    [text.output, text.outputHint],
    [text.uploadFile, text.uploadFileHint],
    [text.uploadRequest, text.uploadRequestHint],
  ];
  assert.deepEqual(await pairs(), expected(TEXT.settings.system.quotas));
  setLanguage("en");
  try {
    assert.deepEqual(await pairs(), expected(TEXT.settings.system.quotas));
  } finally { setLanguage("zh-CN"); }
});

test("Swarm search hides native fields and patches only the selected engine", async () => {
  const settings = web();
  const client = new Client(call => { if (call.method === "PUT") return Object.assign(settings, call.body); return settings; });
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    assert.doesNotMatch(markup(view), /Tavily|Brave|Exa|789|456/);
    assert.equal(view.root.findAllByProps({ role: "switch" }).length, 2, "paid services have no enable switches");
    await act(async () => { handler(view.root.findByProps({ "aria-label": "Bing", role: "switch" }), "onClick"); });
    assert.deepEqual(writes(client)[0]?.body, { freeSearchEngines: { bing: false, duckduckgo: true, "brave-html": false, keenable: false } });
  } finally { await close(view); }
});

test("Hyperbot settings save and remove DeepSeek and Jina keys and configure free engines", async () => {
  const settings: WebSettingsDetails = { ...web(), backend: "hyperbot", webBackend: "hyperbot", hyperbotSearchGateway: true, providers: [] };
  const client = editableWebClient(settings); let confirmation: ConfirmRequest | undefined;
  const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
  const text = TEXT.settings.system.migrated.web;
  const common = TEXT.settings.system.migrated.common;
  try {
    assert.ok(markup(view).includes(text.hyperbotHeading));
    assert.ok(markup(view).includes("Jina"));
    assert.ok(!markup(view).includes(text.fetchHeading));
    const configureButtons = () => view.root.findAllByType("button").filter(node => node.children.includes(text.configure));
    assert.equal(configureButtons().length, 2, "Hyperbot offers DeepSeek and Jina key rows");
    await act(async () => { handler(configureButtons()[0]!, "onClick"); });
    const deepseekKey = randomUUID();
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: deepseekKey } }); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { providerApiKeys: { deepseek: deepseekKey } });
    assert.ok(!markup(view).includes(deepseekKey));
    await act(async () => { handler(configureButtons()[1]!, "onClick"); });
    const jinaKey = randomUUID();
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: jinaKey } }); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[1]?.body, { providerApiKeys: { jina: jinaKey } });
    assert.ok(!markup(view).includes(jinaKey));
    await act(async () => { handler(view.root.findByProps({ "aria-label": `DeepSeek · ${common.remove}` }), "onClick"); });
    const pendingDeepseek = confirmation; assert.ok(pendingDeepseek);
    await act(async () => { await pendingDeepseek.onAccept(); });
    assert.deepEqual(writes(client)[2]?.body, { providerApiKeys: { deepseek: null } });
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Jina · ${common.remove}` }), "onClick"); });
    const pendingJina = confirmation; assert.ok(pendingJina);
    await act(async () => { await pendingJina.onAccept(); });
    assert.deepEqual(writes(client)[3]?.body, { providerApiKeys: { jina: null } });
    await act(async () => { handler(view.root.findByProps({ "aria-label": "Bing", role: "switch" }), "onClick"); });
    assert.deepEqual(writes(client)[4]?.body, { freeSearchEngines: { ...settings.freeSearchEngines, bing: false } });
  } finally { await close(view); }
});

test("the native matrix renders every configurable Web field", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    assert.equal(view.root.findAllByProps({ role: "switch" }).length, 9,
      "four free engines, four paid opt-ins and the DeepSeek master switch");
    for (const label of ["Keenable", "DuckDuckGo", "Bing", "Brave HTML", "Tavily", "Exa", "Brave", "DeepSeek", text.deepseekEnable]) {
      assert.ok(view.root.findByProps({ "aria-label": label, role: "switch" }), `Missing switch: ${label}`);
    }
    for (const provider of ["Jina", "Tavily", "Exa", "Brave", "DeepSeek"]) {
      assert.ok(view.root.findByProps({ "aria-label": `${provider} · ${text.configure}` }), `Missing key control: ${provider}`);
    }
    const fetch = view.root.findByProps({ "aria-label": text.fetchProvider });
    assert.equal(fetch.props.value, "jina");
    assert.deepEqual(fetch.findAllByType("option").map(node => node.props.value), ["jina", "tavily", "exa", "deepseek"]);
    assert.equal(view.root.findByProps({ "aria-label": text.searchCache }).props.value, "789");
    assert.equal(view.root.findByProps({ "aria-label": text.fetchCache }).props.value, "456");
    assert.ok(markup(view).includes(text.paidNativeHint));
    assert.ok(markup(view).includes(text.proxyMoved));
    assert.ok(markup(view).includes(text.nativeActivation));
    assert.ok(!markup(view).includes(text.unsupported), "the native matrix is supported");
  } finally { await close(view); }
});

test("#2401 every web-search mode keeps its row groups in the shared panel", async () => {
  const cases: Array<[string, WebSettingsDetails, number]> = [
    ["hyperbot", { ...web(), backend: "hyperbot", webBackend: "hyperbot", hyperbotSearchGateway: true, providers: [] }, 2],
    ["swarm", web(), 3],
    ["native", nativeWeb(), 4],
  ];
  for (const [label, settings, panels] of cases) {
    const view = await mount(<WebSearchSettings client={nativeClient(settings)} onConfirm={noConfirm} />);
    try {
      assert.equal((markup(view).match(/settings-section is-row-panel/gu) ?? []).length, panels,
        `${label} web search groups no longer all opt into the shared row panel`);
    } finally { await close(view); }
  }
});

test("#2401 科学记忆 keeps its switch row in the shared panel", async () => {
  const client = new Client(call => {
    if (call.path === "/api/memory/settings") return {
      enabled: false, backend: "local", neo4jHttp: "", neo4jUser: "", hasNeo4jPassword: false, memoryGraphStatus: "",
    };
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<MemorySettings client={client} />);
  try {
    assert.equal((markup(view).match(/settings-section is-row-panel/gu) ?? []).length, 1,
      "科学记忆 stopped opting into the shared row panel");
    // #2688: the switch's explanation is a plain subtitle under the title, and
    // the "!" affordance is gone.
    assert.equal(view.root.findAllByProps({ className: "row-hint-affordance" }).length, 0,
      "科学记忆 still hides the switch explanation behind the ! mark");
    const hint = TEXT.settings.system.memory.enabledHint;
    const title = view.root.findAll(node => node.props.className === "row-title"
      && node.findAllByType("strong").some(strong => strong.children.includes(TEXT.settings.system.memory.enabled)));
    assert.equal(title.length, 1, "科学记忆 lost its 启用科学记忆 title row");
    const small = title[0].findAllByType("small").map(node => node.children.join(""));
    assert.deepEqual(small, [hint], "the enabled hint is not the small line under the title");
  } finally { await close(view); }
});

test("the effective Web backend selects the matrix, and no mode renders the unsupported notice", async () => {
  const text = TEXT.settings.system.migrated.web;
  for (const [label, settings, switches, visible, hidden] of [
    ["executor native", nativeWeb({ backend: "native", webBackend: undefined }), 9, "Keenable", "Bocha"],
    ["swarm with product tools", nativeWeb(), 9, "Keenable", "Bocha"],
    ["swarm with its own tools", nativeWeb({ webBackend: "jiuwenswarm" }), 2, "Bocha", "Keenable"],
  ] as const) {
    const view = await mount(<WebSearchSettings client={nativeClient(settings)} onConfirm={noConfirm} />);
    try {
      assert.equal(view.root.findAllByProps({ role: "switch" }).length, switches, label);
      assert.ok(markup(view).includes(visible), `${label} must show ${visible}`);
      assert.ok(!markup(view).includes(hidden), `${label} must not show ${hidden}`);
      assert.ok(!markup(view).includes(text.unsupported), `${label} must not render the unsupported notice`);
    } finally { await close(view); }
  }
});

test("every native free engine switch writes the complete map", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    for (const [label, engine] of [["Keenable", "keenable"], ["DuckDuckGo", "duckduckgo"], ["Bing", "bing"], ["Brave HTML", "brave-html"]] as const) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": label, role: "switch" }), "onClick"); });
      const body = writes(client).at(-1)?.body as { freeSearchEngines: Record<string, boolean> };
      assert.deepEqual(body, { freeSearchEngines: { ...settings.freeSearchEngines } });
      assert.equal(body.freeSearchEngines[engine], false, `${label} is off after one press`);
    }
  } finally { await close(view); }
});

test("paid opt-ins keep the fixed order and never touch the free engines", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    for (const [label, expected] of [
      ["Exa", ["tavily", "exa", "deepseek"]],
      ["Brave", ["tavily", "exa", "brave", "deepseek"]],
      ["Tavily", ["exa", "brave", "deepseek"]],
      ["DeepSeek", ["exa", "brave"]],
    ] as const) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": label, role: "switch" }), "onClick"); });
      assert.deepEqual(writes(client).at(-1)?.body, { paidSearchProviders: expected }, label);
    }
  } finally { await close(view); }
});

test("the DeepSeek master switch and every fetch choice are separate writes", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.deepseekEnable, role: "switch" }), "onClick"); });
    assert.deepEqual(writes(client).at(-1)?.body, { deepseekEnabled: true });
    for (const value of ["tavily", "exa", "deepseek", "jina"]) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": text.fetchProvider }), "onChange", { target: { value } }); });
      assert.deepEqual(writes(client).at(-1)?.body, { fetchProvider: value });
    }
  } finally { await close(view); }
});

test("the fetch reader choices stay disabled until a key (and the DeepSeek switch) allows them", async () => {
  const text = TEXT.settings.system.migrated.web;
  const settings = nativeWeb({
    deepseekEnabled: false,
    providers: [{ provider: "jina", hasApiKey: true }, { provider: "tavily", hasApiKey: true }],
  });
  const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const readerOptions = () => Object.fromEntries(view.root.findByProps({ "aria-label": text.fetchProvider })
    .findAllByType("option").map(option => [option.props.value, option.props.disabled === true]));
  try {
    assert.deepEqual(readerOptions(), { jina: false, tavily: false, exa: true, deepseek: true },
      "a keyless paid reader cannot be chosen");
    for (const provider of ["Exa", "DeepSeek"]) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": `${provider} · ${text.configure}` }), "onClick"); });
      await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: `key-${provider}` } }); });
      await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    }
    assert.deepEqual(readerOptions(), { jina: false, tavily: false, exa: false, deepseek: true },
      "a saved DeepSeek key does not make the reader legal while the switch is off");
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.deepseekEnable, role: "switch" }), "onClick"); });
    assert.deepEqual(readerOptions(), { jina: false, tavily: false, exa: false, deepseek: false });
  } finally { await close(view); }
});

test("a stored reader that lost its key or switch is shown as unavailable", async () => {
  const text = TEXT.settings.system.migrated.web;
  for (const settings of [
    nativeWeb({ fetchProvider: "exa", providers: [{ provider: "jina", hasApiKey: true }] }),
    nativeWeb({ fetchProvider: "deepseek", deepseekEnabled: false }),
  ]) {
    const view = await mount(<WebSearchSettings client={nativeClient(settings)} onConfirm={noConfirm} />);
    try {
      assert.ok(markup(view).includes(text.fetchUnavailable), "the page must explain why the saved reader cannot run");
      assert.equal(view.root.findByProps({ "aria-label": text.fetchProvider }).props.value, settings.fetchProvider);
    } finally { await close(view); }
  }
});

test("turning the DeepSeek switch off releases a DeepSeek reader in the same write", async () => {
  const text = TEXT.settings.system.migrated.web;
  const settings = nativeWeb({ deepseekEnabled: true, fetchProvider: "deepseek" });
  const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.deepseekEnable, role: "switch" }), "onClick"); });
    assert.deepEqual(writes(client).at(-1)?.body, { deepseekEnabled: false, fetchProvider: "jina" });
  } finally { await close(view); }
});

test("removing the active paid reader's key falls back to Jina", async () => {
  const common = TEXT.settings.system.migrated.common;
  for (const [provider, name] of [["tavily", "Tavily"], ["exa", "Exa"]] as const) {
    const settings = nativeWeb({ fetchProvider: provider });
    const client = nativeClient(settings); let confirmation: ConfirmRequest | undefined;
    const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
    try {
      await act(async () => { handler(view.root.findByProps({ "aria-label": `${name} · ${common.remove}` }), "onClick"); });
      await act(async () => { await confirmation?.onAccept(); });
      assert.deepEqual(writes(client).at(-1)?.body, { providerApiKeys: { [provider]: null }, fetchProvider: "jina" }, provider);
      assert.equal(settings.fetchProvider, "jina");
    } finally { await close(view); }
  }
});

test("a run through every group leaves the fields independent and the reader legal", async () => {
  const text = TEXT.settings.system.migrated.web;
  const settings = nativeWeb({ paidSearchProviders: ["tavily", "deepseek"] });
  const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const commitCache = async (label: string, value: string) => {
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
  };
  try {
    for (const engine of ["Keenable", "Bing"]) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": engine, role: "switch" }), "onClick"); });
    }
    await act(async () => { handler(view.root.findByProps({ "aria-label": "Exa", role: "switch" }), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.fetchProvider }), "onChange", { target: { value: "exa" } }); });
    await commitCache(text.searchCache, "120");
    await commitCache(text.fetchCache, "240");
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.deepseekEnable, role: "switch" }), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.fetchProvider }), "onChange", { target: { value: "deepseek" } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.deepseekEnable, role: "switch" }), "onClick"); });

    assert.deepEqual(settings.freeSearchEngines, { bing: false, duckduckgo: true, "brave-html": true, keenable: false });
    assert.deepEqual(settings.paidSearchProviders, ["tavily", "exa", "deepseek"]);
    assert.equal(settings.deepseekEnabled, false, "the switch is off after the last press");
    assert.equal(settings.fetchProvider, "jina", "turning DeepSeek off released its reader");
    assert.equal(settings.searchCacheTtlSeconds, 120);
    assert.equal(settings.fetchCacheTtlSeconds, 240);
    assert.equal(writes(client).length, 9, "each control wrote exactly once");
  } finally { await close(view); }
});

test("cache fields commit valid values and reject out-of-range input", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  const commit = async (label: string, value: string) => {
    const input = view.root.findByProps({ "aria-label": label });
    await act(async () => { handler(input, "onChange", { target: { value } }); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": label }), "onBlur"); });
  };
  try {
    await commit(text.searchCache, "120");
    assert.deepEqual(writes(client).at(-1)?.body, { searchCacheTtlSeconds: 120 });
    await commit(text.searchCache, "2592001");
    assert.equal(view.root.findByProps({ "aria-label": text.searchCache }).props["aria-invalid"], true);
    assert.equal(writes(client).length, 1, "an out-of-range value writes nothing");
    await commit(text.searchCache, "0");
    assert.deepEqual(writes(client).at(-1)?.body, { searchCacheTtlSeconds: 0 });
    await commit(text.fetchCache, "3600");
    assert.deepEqual(writes(client).at(-1)?.body, { fetchCacheTtlSeconds: 3600 });
    await commit(text.fetchCache, "3600");
    assert.equal(writes(client).length, 3, "committing the stored value writes nothing");
  } finally { await close(view); }
});

test("every native provider key can be saved and then removed without being rendered", async () => {
  const text = TEXT.settings.system.migrated.web; const common = TEXT.settings.system.migrated.common;
  const names = { jina: "Jina", tavily: "Tavily", exa: "Exa", brave: "Brave", deepseek: "DeepSeek" } as const;
  for (const provider of ["jina", "tavily", "exa", "brave", "deepseek"] as const) {
    const settings = nativeWeb(); const client = nativeClient(settings); let confirmation: ConfirmRequest | undefined;
    const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
    try {
      await act(async () => { handler(view.root.findByProps({ "aria-label": `${names[provider]} · ${text.configure}` }), "onClick"); });
      const credential = randomUUID();
      await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: ` ${credential} ` } }); });
      await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
      assert.deepEqual(writes(client).at(-1)?.body, { providerApiKeys: { [provider]: credential } }, provider);
      assert.equal(view.root.findAllByType("form").length, 0, "the dialog closes on success");
      assert.ok(!markup(view).includes(credential), "the key never reaches the rendered page");
      await act(async () => { handler(view.root.findByProps({ "aria-label": `${names[provider]} · ${common.remove}` }), "onClick"); });
      assert.ok(confirmation, `removal asks for confirmation: ${provider}`);
      await act(async () => { await confirmation?.onAccept(); });
      assert.equal((writes(client).at(-1)?.body as UpdateWebSettingsRequest).providerApiKeys?.[provider], null, provider);
    } finally { await close(view); }
  }
});

test("the native key dialog can be cancelled or submitted empty without writing", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web; const common = TEXT.settings.system.migrated.common;
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Tavily · ${text.configure}` }), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: "typed-but-cancelled" } }); });
    await act(async () => { handler(button(view, common.cancel), "onClick"); });
    assert.equal(view.root.findAllByType("form").length, 0);
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Tavily · ${text.configure}` }), "onClick"); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.equal(view.root.findAllByType("form").length, 0);
    assert.equal(writes(client).length, 0, "neither cancel nor an empty submit writes");
  } finally { await close(view); }
});

test("removing the DeepSeek key releases the master switch and the DeepSeek fetcher", async () => {
  const settings = nativeWeb({ deepseekEnabled: true, fetchProvider: "deepseek", paidSearchProviders: ["tavily", "deepseek"] });
  const client = nativeClient(settings); let confirmation: ConfirmRequest | undefined;
  const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
  const common = TEXT.settings.system.migrated.common;
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": `DeepSeek · ${common.remove}` }), "onClick"); });
    await act(async () => { await confirmation?.onAccept(); });
    assert.deepEqual(writes(client).at(-1)?.body, {
      providerApiKeys: { deepseek: null }, deepseekEnabled: false, paidSearchProviders: ["tavily"], fetchProvider: "jina",
    });
  } finally { await close(view); }
});

test("a failed native Web write reports the error, keeps the dialog open and does not reload", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings, () => true);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Tavily · ${text.configure}` }), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.key }), "onChange", { target: { value: "will-fail" } }); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.match(markup(view), /Synthetic write failure/);
    assert.equal(view.root.findAllByType("form").length, 1, "the dialog stays open");
    assert.equal(view.root.findByProps({ "aria-label": text.key }).props.value, "will-fail");
    assert.equal(client.calls.filter(call => call.method === "GET").length, 1, "a failed write does not reload");
  } finally { await close(view); }
});

test("every engine can be switched off together, leaving the aggregation without a free or paid source", async () => {
  const settings = nativeWeb(); const client = nativeClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    for (const label of ["Keenable", "DuckDuckGo", "Bing", "Brave HTML"]) {
      await act(async () => { handler(view.root.findByProps({ "aria-label": label, role: "switch" }), "onClick"); });
    }
    assert.deepEqual((writes(client).at(-1)?.body as { freeSearchEngines: Record<string, boolean> }).freeSearchEngines,
      { bing: false, duckduckgo: false, "brave-html": false, keenable: false });
    await act(async () => { handler(view.root.findByProps({ "aria-label": "Tavily", role: "switch" }), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": "DeepSeek", role: "switch" }), "onClick"); });
    assert.deepEqual(writes(client).at(-1)?.body, { paidSearchProviders: [] });
  } finally { await close(view); }
});

test("Swarm credentials support keep, replace and explicit removal without exposing a saved secret", async () => {
  const client = new Client(() => web()); let confirmation: ConfirmRequest | undefined;
  const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
  try {
    await act(async () => { const buttons = view.root.findAllByType("button").filter(node => node.children.includes(TEXT.settings.system.migrated.web.configure)); assert.ok(buttons[3]); handler(buttons[3], "onClick"); });
    await act(async () => { handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.equal(writes(client).length, 0);
    await act(async () => { const buttons = view.root.findAllByType("button").filter(node => node.children.includes(TEXT.settings.system.migrated.web.configure)); assert.ok(buttons[3]); handler(buttons[3], "onClick"); });
    const credential = randomUUID();
    await act(async () => { handler(view.root.findByProps({ "aria-label": TEXT.settings.system.migrated.web.key }), "onChange", { target: { value: ` ${credential} ` } }); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { providerApiKeys: { jina: credential } });
    assert.ok(!markup(view).includes(credential));
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Jina · ${TEXT.settings.system.migrated.common.remove}` }), "onClick"); });
    assert.ok(confirmation); await act(async () => { await confirmation?.onAccept(); });
    assert.deepEqual(writes(client)[1]?.body, { providerApiKeys: { jina: null } });
  } finally { await close(view); }
});

test("a native backend renders the native matrix instead of Swarm-only controls", async () => {
  const client = new Client(() => ({ ...web(), backend: "native" }));
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    assert.equal(view.root.findAllByProps({ role: "switch" }).length, 9);
    assert.ok(markup(view).includes("Keenable"));
    assert.ok(!markup(view).includes("Bocha"));
    assert.ok(!markup(view).includes(TEXT.settings.system.migrated.web.unsupported));
  } finally { await close(view); }
});

test("Runner changes discard late local answers and keep source preferences global", async () => {
  let finishLocal: ((value: unknown) => void) | undefined;
  const local = new Promise(resolve => { finishLocal = resolve; });
  const client = new Client(call => {
    if (call.path === "/api/runners") return [runner("local"), runner("remote", "GPU")];
    if (call.path === "/api/runners/npu") return { selections: {} };
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path === "/api/runners/local/environment-setup") return local;
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [environment(call.path.includes("remote") ? "remote-env" : "local-env")];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.environments.local), "onClick"); });
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.environments.back), "onClick"); });
    await act(async () => { handler(button(view, "GPU"), "onClick"); });
    assert.match(markup(view), /remote-env/);
    await act(async () => { finishLocal?.(setup); });
    assert.doesNotMatch(markup(view), /local-env/);
    assert.equal(client.calls.filter(call => call.path.includes("source-settings")).every(call => call.path === "/api/environment-source-settings"), true);
  } finally { await close(view); }
});

test("a disconnected Runner offers guidance without environment requests", async () => {
  const client = new Client(call => call.path === "/api/runners" ? [runner("remote", "GPU", false)]
    : call.path === "/api/environment-source-settings" ? { condaSource: "upstream", pipSource: "upstream" } : { selections: {} });
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => { handler(button(view, "GPU"), "onClick"); });
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.unavailable)); assert.equal(client.calls.some(call => call.path.includes("/remote/")), false);
  }
  finally { await close(view); }
});

test("initialization exposes failure and retries only the selected Runner", async () => {
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return { ...setup, state: "failed", error: "download failed" };
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  try {
    assert.match(markup(view), /download failed/);
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.environments.retry), "onClick"); });
    assert.deepEqual(writes(client), [{ path: "/api/runners/local/environment-setup", method: "POST", body: { confirmed: true } }]);
  } finally { await close(view); }
});

test("Runner APIs encode identifiers and preserve installation contracts", async () => {
  const client = new Client(() => ({})); const api = runnerEnvironmentApi(client, "remote/a");
  await api.install("env/a", { manager: "pip", packages: ["numpy==2"] });
  await api.remove("env/a");
  assert.deepEqual(writes(client), [
    { path: "/api/runners/remote%2Fa/environments/env%2Fa/install", method: "POST", body: { manager: "pip", packages: ["numpy==2"] } },
    { path: "/api/runners/remote%2Fa/environments/env%2Fa", method: "DELETE", body: undefined },
  ]);
});

proxyTest("proxy defaults preserve bypass settings and Swarm has no misleading Web proxy selector", async () => {
  const client = proxyClient(); const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  try {
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.proxy.swarmNote));
    assert.equal(view.root.findAllByProps({ "aria-label": TEXT.settings.system.migrated.proxy.web }).length, 0);
    await act(async () => { handler(view.root.findAllByType(ListSelect).find(node => node.props.label === TEXT.settings.system.proxies.default)!, "onChange", "proxy:environment"); });
    assert.deepEqual(writes(client)[0]?.body, { defaultPolicy: "proxy:environment" });
  } finally { await close(view); }
});

proxyTest("proxy editing keeps saved credentials out of the draft, preserves them unchanged and displays deletion failures", async () => {
  const settings = proxy(); let confirmation: ConfirmRequest | undefined;
  const client = new Client(call => {
    if (call.method === "DELETE") throw new Error("PROXY_RESOURCE_IN_USE");
    if (call.path === "/api/proxy/settings") return settings;
    if (call.path === "/api/web/settings") return web();
    if (call.path === "/api/mcp/sources") return [];
    if (call.path === "/api/mcp/proxy-policies") return { policies: {} };
    return {};
  });
  const view = await mount(<ProxySettings client={client} onConfirm={request => { confirmation = request; }} />);
  try {
    // The row carries the address on its own line (issue #2425, PT-C1) without
    // the stored userinfo (review F14).
    const storedUrl = settings.servers[1]!.url!;
    const parsedUrl = new URL(storedUrl);
    assert.ok(markup(view).includes(`${parsedUrl.protocol}//${parsedUrl.host}`));
    assert.ok(!markup(view).includes(parsedUrl.username), "the proxy username is not painted");
    assert.ok(!markup(view).includes(parsedUrl.password), "the proxy password is not painted");
    assert.ok(markup(view).includes(TEXT.settings.system.proxies.credentialsSet));
    await act(async () => { const edits = view.root.findAllByType("button").filter(node => node.props.title === TEXT.settings.system.migrated.common.edit); assert.ok(edits[1]); handler(edits[1], "onClick"); });
    const urlInput = view.root.findByProps({ "aria-label": TEXT.settings.system.proxies.url });
    // The draft starts empty (the stored credentials stay on the server); the row
    // behind it is the only place the saved address is shown (PT-C1).
    assert.equal(urlInput.props.value, "");
    assert.equal(urlInput.props.type, "text");
    await act(async () => { const form = view.root.findAllByType("form").at(-1); assert.ok(form); handler(form, "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { name: "Custom", kind: "custom_url" });
    await act(async () => { handler(view.root.findByProps({ "aria-label": `Custom · ${TEXT.settings.system.migrated.common.remove}` }), "onClick"); });
    assert.ok(confirmation); await act(async () => { await confirmation?.onAccept(); });
    assert.match(markup(view), /PROXY_RESOURCE_IN_USE/);
    assert.match(markup(view), /Custom/);
  } finally { await close(view); }
});

proxyTest("MCP proxy overrides deduplicate server IDs and preserve other policies", async () => {
  const settings = proxy();
  const client = new Client(call => {
    if (call.path === "/api/proxy/settings") return settings;
    if (call.path === "/api/web/settings") return web();
    if (call.path === "/api/mcp/sources") return ["A", "B"].map(name => ({ manifest: { id: name, displayName: name, transport: { mcpServerId: "shared" } } }));
    if (call.path === "/api/mcp/proxy-policies") return { policies: { other: "none", shared: "inherit" } };
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  try {
    const selectors = view.root.findAllByType(ListSelect).filter(node => String(node.props.label).startsWith(TEXT.settings.system.migrated.proxy.mcp));
    assert.equal(selectors.length, 1); const selector = selectors[0]; assert.ok(selector);
    await act(async () => { handler(selector, "onChange", "proxy:environment"); });
    assert.deepEqual(writes(client)[0]?.body, { policies: { other: "none", shared: "proxy:environment" } });
  } finally { await close(view); }
});

test("custom environments create, install and delete on one Runner; base environments stay read-only", async () => {
  let environments: Environment[] = [{ ...environment("base"), kind: "starter" }];
  let confirmation: ConfirmRequest | undefined;
  let finishCreation: (() => void) | undefined;
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.method === "POST" && call.path.endsWith("/environments")) return new Promise(resolve => {
      finishCreation = () => { environments = [...environments, environment("analysis")]; resolve(environment("analysis")); };
    });
    if (call.method === "DELETE") { environments = environments.filter(item => item.id !== "analysis"); return {}; }
    if (call.path.endsWith("/install")) return { status: "ready" };
    if (call.path.endsWith("/environments")) return environments;
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={request => { confirmation = request; }} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    await act(async () => { handler(button(view, "base"), "onClick"); });
    assert.equal(view.root.findAllByType("textarea").length, 0);
    assert.equal(view.root.findAllByType("button").some(node => node.children.includes(TEXT.settings.system.migrated.common.remove)), false);
    await act(async () => { const closeButton = view.root.findAllByType("button").find(node => node.props.className === "settings-modal-close"); assert.ok(closeButton); handler(closeButton, "onClick"); });
    await act(async () => { handler(button(view, text.create), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.name }), "onChange", { target: { value: " analysis " } }); });
    await act(async () => { const form = view.root.findAllByType("form").at(-1); assert.ok(form); handler(form, "onSubmit", { preventDefault() {} }); });
    assert.ok(markup(view).includes(text.creating));
    assert.ok(!markup(view).includes(TEXT.settings.system.saving));
    await act(async () => { finishCreation?.(); });
    assert.ok(markup(view).includes(text.created));
    assert.ok(!markup(view).includes(TEXT.settings.system.migrated.common.saved));
    assert.deepEqual(writes(client)[0], { path: "/api/runners/local/environments", method: "POST", body: { name: "analysis", language: "python" } });
    await act(async () => { handler(button(view, "analysis"), "onClick"); });
    await act(async () => { handler(view.root.findByProps({ "aria-label": `analysis · ${text.packages}` }), "onChange", { target: { value: "numpy==2, pandas\nscipy" } }); });
    await act(async () => { const form = view.root.findAllByType("form").at(-1); assert.ok(form); await handler(form, "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[1]?.body, { manager: "conda", packages: ["numpy==2", "pandas", "scipy"] });
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.common.remove), "onClick"); });
    assert.ok(confirmation); await act(async () => { await confirmation?.onAccept(); });
    assert.deepEqual(writes(client)[2], { path: "/api/runners/local/environments/analysis", method: "DELETE", body: undefined });
    assert.equal(view.root.findAllByProps({ role: "dialog" }).length, 0);
  } finally { await close(view); }
});

test("an external environment names its authorization and installs only after confirmation", async () => {
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "x86_64",
      inputPath: "/venvs/venv",
      installAudit: [{
        after: [],
        at: "2026-01-01T00:00:00Z",
        before: [{ name: "numpy", version: "2.0.0" }],
        error: "ERROR: Could not find a version that satisfies the requirement missing==9.9.9 (from versions: none) https://user:secret@example/simple",
        packages: ["missing==9.9.9"],
      }],
      installAuthorized: false,
      interpreterPath: "/venvs/venv/bin/python",
      platform: "linux",
      prefixPath: "/venvs/venv",
      provenanceId: "provenance",
      pythonVersion: "3.12.1",
      validation: { checkedAt: "", packages: [{ name: "numpy", version: "2.0.0" }], status: "valid" },
    },
    kind: "external",
  };
  let authorized = false;
  let confirmation: ConfirmRequest | undefined;
  const current = (): Environment => ({ ...external, external: { ...external.external!, installAuthorized: authorized } });
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [{
      channels: [], createdAt: "", environmentId: "venv", id: "external-rev-1", language: "python", languageVersion: "3.12",
      packages: ["numpy 2.0.0"], packageSpecHash: "hash", platform: "linux", provisioner: "external", runnerVersion: "test",
      snapshot: { hash: "hash", id: "hash" },
    }];
    if (call.method === "PUT" && call.path.endsWith("/authorization")) {
      authorized = (call.body as { authorized: boolean }).authorized;
      return current();
    }
    if (call.path.endsWith("/install")) return { status: "succeeded" };
    if (call.path.endsWith("/environments")) return [current()];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local"
    onConfirm={request => { confirmation = request; }} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    assert.ok(markup(view).includes(text.externalReadOnly));
    await act(async () => { handler(button(view, "venv"), "onClick"); });
    const toggle = view.root.findByProps({ "aria-label": text.externalAuthorize });
    assert.equal(toggle.props["aria-checked"], false);
    await act(async () => { handler(toggle, "onClick"); });
    assert.ok(confirmation);
    assert.equal(confirmation?.title, text.externalAuthorizeTitle);
    await act(async () => { await confirmation?.onAccept(); });
    assert.deepEqual(writes(client)[0],
      { path: "/api/runners/local/environments/venv/authorization", method: "PUT", body: { authorized: true } });
    assert.ok(markup(view).includes(text.externalAuthorized));
    assert.equal(view.root.findByProps({ "aria-label": text.externalAuthorize }).props["aria-checked"], true);
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": `venv · ${text.packages}` }), "onChange", { target: { value: "pandas" } });
    });
    await act(async () => {
      const form = view.root.findAllByType("form").at(-1); assert.ok(form);
      await handler(form, "onSubmit", { preventDefault() {} });
    });
    assert.deepEqual(writes(client)[1]?.body, { manager: "pip", packages: ["pandas"] });
  } finally { await close(view); }
});

test("a failed external install shows the package manager reason in the red error", async () => {
  const failure = "ERROR: Could not find a version that satisfies the requirement missing==9.9.9 (from versions: none)\n"
    + "ERROR: No matching distribution found for missing==9.9.9 https://user:secret@example/simple";
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "arm64", inputPath: "/tmp/sd-ext-venv", installAuthorized: true,
      installAudit: [{ after: [], at: "2026-01-01T00:00:00Z", before: [{ name: "numpy", version: "2.0.0" }], error: "ERROR: No matching distribution found for previous==1.0.0", packages: ["previous==1.0.0"] }],
      interpreterPath: "/tmp/sd-ext-venv/bin/python", platform: "macos", prefixPath: "/tmp/sd-ext-venv",
      provenanceId: "provenance", pythonVersion: "3.12.15",
      validation: { checkedAt: "", packages: [{ name: "numpy", version: "2.0.0" }], status: "valid" },
    },
    kind: "external",
  };
  let attempted = false;
  const current = (): Environment => attempted ? {
    ...external,
    external: {
      ...external.external!,
      installAudit: [...external.external!.installAudit!, {
        after: [], at: "2026-01-01T00:00:05Z", before: [{ name: "numpy", version: "2.0.0" }], error: failure, packages: ["missing==9.9.9"],
      }],
    },
  } : external;
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("/install")) { attempted = true; throw new Error("The package installation failed."); }
    if (call.path.endsWith("/environments")) return [current()];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    await act(async () => { handler(button(view, "venv"), "onClick"); });
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": `venv · ${text.packages}` }), "onChange", { target: { value: "missing==9.9.9" } });
    });
    await act(async () => {
      const form = view.root.findAllByType("form").at(-1); assert.ok(form);
      await handler(form, "onSubmit", { preventDefault() {} });
    });
    const card = markup(view);
    assert.ok(card.includes("The package installation failed."));
    assert.ok(card.includes("ERROR: No matching distribution found for missing==9.9.9"));
    assert.ok(!card.includes("ERROR: Could not find a version"));
    assert.ok(card.includes("[url]"));
    assert.ok(!card.includes("user:secret"));
  } finally { await close(view); }
});

test("a failed install does not append a previous attempt's audit reason", async () => {
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "arm64", inputPath: "/tmp/sd-ext-venv", installAuthorized: true,
      installAudit: [{
        after: [], at: "2020-01-01T00:00:00Z", before: [{ name: "numpy", version: "2.0.0" }],
        error: "ERROR: No matching distribution found for previous==1.0.0", packages: ["previous==1.0.0"],
      }],
      interpreterPath: "/tmp/sd-ext-venv/bin/python", platform: "macos", prefixPath: "/tmp/sd-ext-venv",
      provenanceId: "provenance", pythonVersion: "3.12.15",
      validation: { checkedAt: "", packages: [{ name: "numpy", version: "2.0.0" }], status: "valid" },
    },
    kind: "external",
  };
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("/install")) throw new Error("Local wheel paths require an Agent Session workspace");
    if (call.path.endsWith("/environments")) return [external];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    await act(async () => { handler(button(view, "venv"), "onClick"); });
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": `venv · ${text.packages}` }), "onChange", { target: { value: "missing==9.9.9" } });
    });
    await act(async () => {
      const form = view.root.findAllByType("form").at(-1); assert.ok(form);
      await handler(form, "onSubmit", { preventDefault() {} });
    });
    const card = markup(view);
    assert.ok(card.includes("Local wheel paths require an Agent Session workspace"));
    assert.ok(!card.includes("previous==1.0.0"));
  } finally { await close(view); }
});

test("a standalone Python environment says so on the card and in the authorization prompt", async () => {
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "x86_64", flavor: "standalone", inputPath: "/sdks/python3.12",
      installAuthorized: false, interpreterPath: "/sdks/python3.12/bin/python",
      platform: "linux", prefixPath: "/sdks/python3.12", provenanceId: "provenance",
      pythonVersion: "3.12.1",
      validation: { checkedAt: "", packages: [{ name: "numpy", version: "2.0.0" }], status: "valid" },
    },
    kind: "external",
  };
  let confirmation: ConfirmRequest | undefined;
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return { ...setup, external: { supported: true, readOnlyEnforced: true } };
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("/environments")) return [external];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local"
    onConfirm={request => { confirmation = request; }} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    assert.equal(cardLabel(view, "venv"), `PYTHON · ${text.externalStandaloneReadOnly}`);
    await act(async () => { handler(button(view, "venv"), "onClick"); });
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": text.externalAuthorize }), "onClick");
    });
    assert.equal(confirmation?.body, text.externalAuthorizeBodyStandalone);
  } finally { await close(view); }
});

test("a Runner without read-only enforcement says so in the note and on the card", async () => {
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "x86_64", inputPath: "C:\\envs\\venv", installAuthorized: false,
      interpreterPath: "C:\\envs\\venv\\Scripts\\python.exe", platform: "windows",
      prefixPath: "C:\\envs\\venv", provenanceId: "provenance", pythonVersion: "3.12.1",
      validation: { checkedAt: "", packages: [], status: "valid" },
    },
    kind: "external",
  };
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return { ...setup, external: { readOnlyEnforced: false, supported: true } };
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [external];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    assert.ok(markup(view).includes(text.externalUnenforcedNote));
    assert.equal(cardLabel(view, "venv"), `PYTHON · ${text.externalUnenforced}`);
  } finally { await close(view); }
});

test("a Runner that enforces read-only shows neither the note nor the unenforced label", async () => {
  const external: Environment = {
    ...environment("venv"),
    currentRevisionId: "external-rev-1",
    external: {
      architecture: "x86_64", inputPath: "/venvs/venv", installAuthorized: false,
      interpreterPath: "/venvs/venv/bin/python", platform: "linux",
      prefixPath: "/venvs/venv", provenanceId: "provenance", pythonVersion: "3.12.1",
      validation: { checkedAt: "", packages: [], status: "valid" },
    },
    kind: "external",
  };
  const client = new Client(call => {
    if (call.path === "/api/runners") return [];
    if (call.path.endsWith("environment-setup")) return { ...setup, external: { readOnlyEnforced: true, supported: true } };
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [external];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.environments;
  try {
    assert.ok(!markup(view).includes(text.externalUnenforcedNote));
    assert.equal(cardLabel(view, "venv"), `PYTHON · ${text.externalReadOnly}`);
  } finally { await close(view); }
});

test("#2401 the package-source rows share one panel", async () => {
  const client = new Client(() => ({ condaSource: "upstream", pipSource: "upstream" }));
  const view = await mount(<EnvironmentSources client={client} />);
  try {
    assert.equal((markup(view).match(/settings-section is-row-panel/gu) ?? []).length, 1,
      "运行环境的包源组 stopped opting into the shared row panel");
  } finally { await close(view); }
});

test("#2401 the environment catalog renders as one light panel", async () => {
  const client = new Client(call => {
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [environment("alpha"), environment("beta")];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  try {
    const lists = view.root.findAll(node => node.props?.className === "settings-list environment-list");
    assert.equal(lists.length, 1, "the environment catalog left its shared list panel");
    const cards = lists[0]!.findAll(node =>
      typeof node.props?.className === "string" && node.props.className.split(" ").includes("environment-card"));
    assert.equal(cards.length, 2, "an environment card left the panel");
  } finally { await close(view); }
});

test("package source selections save quietly, reject unsupported presets and report failures", async () => {
  let refuseWrite = false;
  const client = new Client(call => {
    if (call.method === "PUT" && refuseWrite) throw new Error("package source write refused");
    if (call.path === "/api/runners") return [{ id: "offline", runnerStatus: { state: "disconnected" } }];
    return { condaSource: "upstream", pipSource: "upstream" };
  });
  const view = await mount(<EnvironmentSources client={client} />);
  try {
    const text = TEXT.settings.system.migrated.environments;
    const select = (label: string) => {
      const node = view.root.findAllByType(ListSelect).find(item => item.props.label === label);
      assert.ok(node, `Missing ListSelect: ${label}`);
      return node;
    };
    const conda = select(text.conda);
    const pip = select(text.pip);
    assert.equal(view.root.findAllByType("select").length, 0, "package sources still draw a native select");
    assert.equal(conda.props.caption, false, "the row title is the only caption");
    assert.equal(pip.props.caption, false);
    assert.equal(conda.props.choices.some((choice: { value: string }) => choice.value === "huawei"), false,
      "Conda has no Huawei Cloud preset");
    const trigger = view.root.findAllByType("button").filter(node => node.props["aria-label"] === text.conda);
    assert.equal(trigger.length, 1, "the ListSelect trigger carries the accessible name");
    assert.equal(trigger[0]!.props["aria-haspopup"], "listbox");
    await act(async () => { handler(pip, "onChange", "huawei"); });
    assert.equal(view.root.findAllByType("button").some(node => node.children.includes(TEXT.settings.system.migrated.common.save)), false);
    assert.deepEqual(writes(client), [{ path: "/api/environment-source-settings", method: "PUT", body: { pipSource: "huawei" } }]);
    assert.ok(!markup(view).includes(TEXT.settings.system.migrated.common.saved));
    refuseWrite = true;
    await act(async () => { handler(select(text.conda), "onChange", "ustc"); });
    assert.match(markup(view), /package source write refused/);
  } finally { await close(view); }
});

test("package source ListSelect controls disable while a save is in flight", async () => {
  let release!: () => void;
  let settings = { condaSource: "upstream", pipSource: "upstream" };
  const client = new Client(async call => {
    if (call.method === "PUT") {
      await new Promise<void>(resolve => { release = resolve; });
      settings = { ...settings, ...call.body as Record<string, string> };
      return settings;
    }
    return settings;
  });
  const view = await mount(<EnvironmentSources client={client} />);
  try {
    const text = TEXT.settings.system.migrated.environments;
    const trigger = (label: string) => {
      const node = view.root.findAllByType("button").find(item => item.props["aria-label"] === label);
      assert.ok(node, `Missing ListSelect trigger: ${label}`);
      return node;
    };
    const pip = view.root.findAllByType(ListSelect).find(node => node.props.label === text.pip);
    assert.ok(pip);
    await act(async () => { handler(pip, "onChange", "tsinghua"); });
    assert.equal(trigger(text.conda).props.disabled, true);
    assert.equal(trigger(text.pip).props.disabled, true);
    await act(async () => {
      release();
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    });
    assert.equal(trigger(text.conda).props.disabled, false);
    assert.equal(trigger(text.pip).props.disabled, false);
    assert.equal(trigger(text.pip).findAllByType("span")[0]!.children.join(""), text.sourceLabels.tsinghua);
  } finally { await close(view); }
});

test("install-source presets follow the interface language instead of component literals", async () => {
  const client = new Client(() => ({ condaSource: "tsinghua", pipSource: "upstream" }));
  const sources = () => TEXT.settings.system.migrated.environments;
  const chinese = await mount(<EnvironmentSources client={client} />);
  try {
    assert.deepEqual(optionLabels(chinese, sources().conda), ["官方源", "清华 TUNA", "中科大 USTC"]);
    assert.deepEqual(optionLabels(chinese, sources().pip), ["官方源", "清华 TUNA", "中科大 USTC", "华为云"]);
  } finally { await close(chinese); }
  setLanguage("en");
  try {
    const english = await mount(<EnvironmentSources client={client} />);
    try {
      assert.deepEqual(optionLabels(english, sources().conda), ["Official upstream", "Tsinghua TUNA", "USTC"]);
      assert.deepEqual(optionLabels(english, sources().pip), ["Official upstream", "Tsinghua TUNA", "USTC", "Huawei Cloud"]);
    } finally { await close(english); }
  } finally { setLanguage("zh-CN"); }
});

proxyTest("the seeded proxy route is localized only while its stored name and kind still match", async () => {
  const proxies = () => TEXT.settings.system.proxies;
  try {
    const seededZh = await proxyLabels(proxy());
    assert.deepEqual(seededZh.labels, [proxies().none, "环境变量", `Custom · ${proxies().kindCustom}`]);
    assert.ok(seededZh.titles.includes("环境变量"), "the untouched seed shows the localized name");
    assert.ok(!seededZh.titles.includes("Environment variables"), "the seeded English name is not rendered in Chinese");
    assert.ok(seededZh.titles.includes("Custom"), "another record keeps its editable name");
    assert.equal(seededZh.writes, 0, "displaying a name must not rewrite the record");

    const renamedZh = await proxyLabels(proxyVariant("公司代理", "environment"));
    assert.deepEqual(renamedZh.labels, [proxies().none, `公司代理 · ${proxies().kindEnvironment}`, `Custom · ${proxies().kindCustom}`]);
    assert.ok(renamedZh.titles.includes("公司代理"), "a renamed built-in keeps its stored name");
    assert.ok(!renamedZh.titles.includes("环境变量"), "a renamed built-in is never overridden by the display default");
    assert.equal(renamedZh.writes, 0);

    const kindZh = await proxyLabels(proxyVariant("Environment variables", "system"));
    assert.deepEqual(kindZh.labels, [proxies().none, `Environment variables · ${proxies().kindSystem}`, `Custom · ${proxies().kindCustom}`]);
    assert.ok(kindZh.titles.includes("Environment variables"), "a changed kind keeps the stored name");
    assert.equal(kindZh.writes, 0);

    const namedLikeKind = proxy();
    const custom = namedLikeKind.servers[1]; assert.ok(custom);
    namedLikeKind.servers[1] = { ...custom, kind: "environment", name: "环境变量" };
    const userNamedZh = await proxyLabels(namedLikeKind);
    assert.ok(userNamedZh.labels.includes("环境变量 · 环境变量"), "a user-created route keeps its kind caption");

    setLanguage("en");
    const seededEn = await proxyLabels(proxy());
    assert.deepEqual(seededEn.labels, [proxies().none, "Environment variables", `Custom · ${proxies().kindCustom}`]);
    assert.ok(seededEn.titles.includes("Environment variables"));
    assert.equal(seededEn.writes, 0);

    const renamedEn = await proxyLabels(proxyVariant("Corp proxy", "environment"));
    assert.deepEqual(renamedEn.labels, [proxies().none, `Corp proxy · ${proxies().kindEnvironment}`, `Custom · ${proxies().kindCustom}`]);
    assert.ok(renamedEn.titles.includes("Corp proxy"));

    const kindEn = await proxyLabels(proxyVariant("Environment variables", "system"));
    assert.deepEqual(kindEn.labels, [proxies().none, `Environment variables · ${proxies().kindSystem}`, `Custom · ${proxies().kindCustom}`]);
    assert.ok(kindEn.titles.includes("Environment variables"));
  } finally { setLanguage("zh-CN"); }
});

proxyTest("every proxy row reports its own connection state, and one test moves nothing else", async () => {
  const settings = proxy(); settings.defaultPolicy = "proxy:custom";
  const client = new Client(call => {
    if (call.path === "/api/proxy/settings") return settings;
    if (call.path === "/api/web/settings") return web();
    if (call.path === "/api/mcp/sources") return [];
    if (call.path === "/api/mcp/proxy-policies") return { policies: {} };
    if (call.path === "/api/proxy/test") {
      const body = call.body as { mode: string };
      return body.mode === "environment"
        ? { ok: true, message: "Reached the download source", elapsedMs: 742, target: "https://example.test" }
        : { ok: false, message: "Download source unreachable", elapsedMs: 5, target: "https://example.test" };
    }
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.proxies;
  try {
    // Nothing has run yet: every row says so, in the row itself (PT-L1/PT-T1).
    assert.equal(markup(view).match(new RegExp(text.statusUntested, "g"))?.length, 2);
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.proxy.test), "onClick"); });
    // One request per route that has a proxy of its own, each naming that route.
    assert.deepEqual(writes(client).map(call => call.body), [
      { mode: "environment", noProxy: "localhost" },
      { mode: "url", url: settings.servers[1]?.url, noProxy: "localhost" },
    ]);
    // The success shows only how long it took; the failure keeps its reason on
    // that row's own status, not in a line that pushes the sections down.
    assert.match(markup(view), /742ms/);
    assert.equal(markup(view).match(new RegExp(text.statusFailed, "g"))?.length, 1);
    assert.match(markup(view), /Download source unreachable/);
    assert.equal(markup(view).match(new RegExp(text.statusUntested, "g")) ?? null, null);
    // A save note is no longer left between the sections (PT-C3).
    assert.ok(!markup(view).includes(TEXT.settings.system.migrated.common.saved));
  } finally { await close(view); }
});

proxyTest("the default policy lists the built-in routes before the custom ones and marks them", async () => {
  const view = await mount(<ProxySettings client={proxyClient()} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.proxies;
  try {
    const select = view.root.findAllByType(ListSelect).find(node => node.props.label === text.default);
    assert.ok(select);
    const choices = select.props.choices as { badge?: string; value: string }[];
    // PD-T1: the built-ins come first; PX-V3: they carry the 内置 badge.
    assert.deepEqual(choices.map(choice => choice.value), ["none", "proxy:environment", "proxy:custom"]);
    assert.equal(choices[1]?.badge, text.builtIn);
    assert.equal(choices[2]?.badge, undefined);
  } finally { await close(view); }
});

proxyTest("proxy bypass edits are explicit and keep the current default policy", async () => {
  const client = proxyClient(); const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": `localhost · ${TEXT.settings.system.migrated.common.edit}` }), "onClick"); });
    await act(async () => { handler(view.root.findAllByType("input").find(node => node.props["aria-label"] === TEXT.settings.system.migrated.proxy.noProxy)!, "onChange", { target: { value: " .example.test " } }); });
    assert.equal(writes(client).length, 0);
    await act(async () => { handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { defaultPolicy: "none", noProxy: ".example.test" });
  } finally { await close(view); }
});

test("two immediate setting writes cannot race each other", async () => {
  let finish: ((value: unknown) => void) | undefined;
  const pending = new Promise(resolve => { finish = resolve; });
  const client = new Client(call => call.method === "PUT" ? pending : web());
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => {
      handler(view.root.findByProps({ role: "switch", "aria-label": "Bing" }), "onClick");
      handler(view.root.findByProps({ role: "switch", "aria-label": "DuckDuckGo" }), "onClick");
    });
    assert.equal(writes(client).length, 1);
    assert.equal(view.root.findByProps({ role: "switch", "aria-label": "Bing" }).props.disabled, true);
    await act(async () => { finish?.(web()); });
  } finally { await close(view); }
});

function nativeClient(settings: WebSettingsDetails, fail: (call: Call) => boolean = () => false) {
  return new Client(call => {
    if (call.method === "PUT" && fail(call)) throw new Error("Synthetic write failure");
    if (call.method === "PUT") {
      const { providerApiKeys, ...values } = call.body as UpdateWebSettingsRequest;
      Object.assign(settings, values);
      for (const [provider, value] of Object.entries(providerApiKeys ?? {})) {
        const state = settings.providers.find(item => item.provider === provider);
        if (state) state.hasApiKey = value !== null;
        else if (value !== null) settings.providers.push({ provider: provider as WebKeyProvider, hasApiKey: true });
      }
    }
    return settings;
  });
}
function editableWebClient(settings: WebSettingsDetails) {
  return new Client(call => {
    if (call.method === "PUT") {
      const { providerApiKeys, ...values } = call.body as UpdateWebSettingsRequest;
      Object.assign(settings, values);
      for (const [provider, value] of Object.entries(providerApiKeys ?? {})) {
        const state = settings.providers.find(item => item.provider === provider);
        if (state) state.hasApiKey = value !== null;
        else settings.providers.push({ provider: provider as WebSettingsDetails["providers"][number]["provider"], hasApiKey: value !== null });
      }
    }
    return settings;
  });
}
async function openDeepseekKey(view: ReactTestRenderer) {
  await act(async () => {
    const controls = view.root.findAllByType("button").filter(node => node.children.includes(TEXT.settings.system.migrated.web.configure));
    assert.equal(controls.length, 5, "DeepSeek belongs with the other four paid providers");
    assert.ok(controls[4]); handler(controls[4], "onClick");
  });
}

test("DeepSeek has no enable switches and legacy disabled credentials require an explicit save", async () => {
  const settings: WebSettingsDetails = { ...web(), fetchProvider: "deepseek", providers: [{ provider: "deepseek", hasApiKey: true }] };
  const client = editableWebClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    assert.equal(view.root.findAllByProps({ role: "switch" }).length, 2);
    assert.equal(view.root.findByProps({ "aria-label": text.fetchProvider }).props.value, "jina");
    assert.ok(markup(view).includes(text.searchInactive));
    assert.equal(writes(client).length, 0, "opening settings must not start paid operations");
    await openDeepseekKey(view);
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { deepseekEnabled: true, paidSearchProviders: ["exa", "deepseek"], fetchProvider: "jina" });
    assert.ok(!markup(view).includes(text.searchInactive));
  } finally { await close(view); }
});

test("saving a DeepSeek key enables paid search without selecting it for fetching", async () => {
  const settings = web(); const client = editableWebClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    await openDeepseekKey(view);
    const credential = randomUUID();
    await act(async () => { handler(view.root.findByProps({ "aria-label": TEXT.settings.system.migrated.web.key }), "onChange", { target: { value: credential } }); });
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { providerApiKeys: { deepseek: credential }, deepseekEnabled: true, paidSearchProviders: ["exa", "deepseek"] });
    assert.equal(settings.fetchProvider, "jina");
    assert.equal(view.root.findByProps({ "aria-label": TEXT.settings.system.migrated.web.fetchProvider }).props.value, "jina");
    assert.ok(!markup(view).includes(credential));
  } finally { await close(view); }
});

test("removing the shared DeepSeek key disables search and restores default fetching", async () => {
  const settings: WebSettingsDetails = { ...web(), deepseekEnabled: true, fetchProvider: "deepseek", providers: [{ provider: "deepseek", hasApiKey: true }] };
  const client = editableWebClient(settings); let confirmation: ConfirmRequest | undefined;
  const view = await mount(<WebSearchSettings client={client} onConfirm={request => { confirmation = request; }} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    assert.ok(markup(view).includes(text.fetchCost));
    await act(async () => { handler(view.root.findByProps({ "aria-label": `DeepSeek · ${TEXT.settings.system.migrated.common.remove}` }), "onClick"); });
    assert.ok(confirmation); await act(async () => { await confirmation?.onAccept(); });
    assert.deepEqual(writes(client)[0]?.body, { providerApiKeys: { deepseek: null }, deepseekEnabled: false, paidSearchProviders: ["exa"], fetchProvider: "jina" });
    assert.equal(view.root.findByProps({ "aria-label": text.fetchProvider }).props.value, "jina");
    assert.ok(!markup(view).includes(text.fetchCost));
  } finally { await close(view); }
});

test("fetch selection shares the saved key and switching back keeps paid search enabled", async () => {
  const settings: WebSettingsDetails = { ...web(), providers: [{ provider: "deepseek", hasApiKey: true }] };
  const client = editableWebClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.fetchProvider }), "onChange", { target: { value: "deepseek" } }); });
    assert.deepEqual(writes(client)[0]?.body, { fetchProvider: "deepseek", deepseekEnabled: true, paidSearchProviders: ["exa", "deepseek"] });
    assert.ok(markup(view).includes(text.fetchCost));
    await act(async () => { handler(view.root.findByProps({ "aria-label": text.fetchProvider }), "onChange", { target: { value: "jina" } }); });
    assert.deepEqual(writes(client)[1]?.body, { fetchProvider: "jina" });
    assert.ok(!markup(view).includes(text.fetchCost));
    assert.equal(settings.deepseekEnabled, true);
    assert.deepEqual(settings.paidSearchProviders, ["exa", "deepseek"]);
  } finally { await close(view); }
});

test("DeepSeek fetching requires the shared paid-provider key", async () => {
  const client = editableWebClient(web());
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.web;
  try {
    assert.ok(markup(view).includes(text.keyRequired));
    const selector = view.root.findByProps({ "aria-label": text.fetchProvider });
    const option = selector.findAllByType("option").find(node => node.props.value === "deepseek");
    assert.ok(option); assert.equal(option.props.disabled, true);
    await act(async () => { handler(selector, "onChange", { target: { value: "deepseek" } }); });
    assert.equal(writes(client).length, 0);
  } finally { await close(view); }
});

test("DeepSeek credential updates preserve native-only fetch settings", async () => {
  const settings: WebSettingsDetails = { ...web(), deepseekEnabled: true, fetchProvider: "exa", providers: [{ provider: "deepseek", hasApiKey: true }] };
  const client = editableWebClient(settings);
  const view = await mount(<WebSearchSettings client={client} onConfirm={noConfirm} />);
  try {
    await openDeepseekKey(view);
    await act(async () => { await handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.deepEqual(writes(client)[0]?.body, { deepseekEnabled: true, paidSearchProviders: ["exa", "deepseek"] });
    assert.equal(settings.fetchProvider, "exa");
  } finally { await close(view); }
});

test("runtime overview owns shared sources while each Runner detail owns multiple environments", async () => {
  const client = new Client(call => {
    if (call.path === "/api/runners") return [runner("local"), runner("remote", "GPU")];
    if (call.path === "/api/runners/npu") return { selections: {} };
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [environment(call.path.includes("remote") ? "GPU-analysis" : "local-analysis"), environment("second-environment")];
    throw new Error(`Unexpected ${call.path}`);
  });
  const text = TEXT.settings.system.migrated.environments;
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    assert.ok(markup(view).includes(text.local)); assert.match(markup(view), /GPU/);
    assert.ok(markup(view).includes(text.sources));
    assert.equal(client.calls.some(call => call.path.includes("environment-setup") || call.path === "/api/runners/npu"), false);
    await act(async () => { handler(button(view, text.local), "onClick"); });
    assert.match(markup(view), /local-analysis/); assert.match(markup(view), /second-environment/);
    assert.ok(!markup(view).includes(text.setup), "ready environments need no separate initialization status row");
    assert.ok(!markup(view).includes(text.catalog), "the environment list needs no second heading");
    assert.ok(!markup(view).includes(text.sources));
    assert.ok(!markup(view).includes(TEXT.settings.runtime.runner.add));
    assert.ok(!markup(view).includes(TEXT.settings.runtime.runner.delete));
    assert.ok(!markup(view).includes(TEXT.settings.runtime.runner.disconnect));
    assert.equal(view.root.findAllByType("details").length, 0, "machine resources stay visible in detail");
    await act(async () => { handler(button(view, text.back), "onClick"); });
    assert.ok(markup(view).includes(text.sources));
    await act(async () => { handler(button(view, "GPU"), "onClick"); });
    assert.match(markup(view), /GPU-analysis/); assert.doesNotMatch(markup(view), /local-analysis/);
    assert.ok(markup(view).includes(TEXT.settings.runtime.runner.disconnect));
    assert.ok(markup(view).includes(TEXT.settings.runtime.runner.credentials.heading));
    assert.ok(!markup(view).includes(text.sources));
  } finally { await close(view); }
});

test("runtime system settings contain no project selection controls or project requests", async () => {
  const client = new Client(call => {
    if (call.path === "/api/runners") return [runner("local"), runner("remote", "GPU")];
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    assert.equal(view.root.findAllByType("input").length, 0);
    assert.equal(client.calls.some(call => call.path.includes("/projects")), false);
    assert.equal(writes(client).length, 0);
  } finally { await close(view); }
});

test("remote connection actions stay scoped to the selected Runner", async () => {
  let connected = false;
  const client = new Client(call => {
    if (call.path === "/api/runners") return [runner("local"), runner("remote", "GPU", connected)];
    if (call.path === "/api/runners/npu") return { selections: {} };
    if (call.path === "/api/runners/remote/connect") { connected = true; return {}; }
    if (call.path === "/api/runners/remote/disconnect") { connected = false; return {}; }
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environments") || call.path.endsWith("environment-revisions")) return [];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    await act(async () => { handler(button(view, "GPU"), "onClick"); });
    await act(async () => { await handler(button(view, TEXT.settings.runtime.runner.connect), "onClick"); });
    assert.equal(writes(client)[0]?.path, "/api/runners/remote/connect");
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.heading));
    await act(async () => { await handler(button(view, TEXT.settings.runtime.runner.disconnect), "onClick"); });
    assert.equal(writes(client)[1]?.path, "/api/runners/remote/disconnect");
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.unavailable));
  } finally { await close(view); }
});

test("deleting a remote Runner returns to the overview and leaves built-in environments untouched", async () => {
  let removed = false; let confirmation: ConfirmRequest | undefined;
  const client = new Client(call => {
    if (call.path === "/api/runners") return removed ? [runner("local")] : [runner("local"), runner("remote", "GPU")];
    if (call.path === "/api/runners/npu") return { selections: {} };
    if (call.method === "DELETE") { removed = true; return { deleted: "remote" }; }
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return setup;
    if (call.path.endsWith("environments") || call.path.endsWith("environment-revisions")) return [];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RuntimeSettings client={client} onConfirm={request => { confirmation = request; }} />);
  try {
    await act(async () => { handler(button(view, "GPU"), "onClick"); });
    await act(async () => { handler(button(view, TEXT.settings.runtime.runner.delete), "onClick"); });
    assert.ok(confirmation); await act(async () => { await confirmation?.onAccept(); });
    assert.equal(writes(client).length, 1);
    assert.equal(writes(client)[0]?.path, "/api/remote-hosts/remote");
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.sources));
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.local));
    assert.equal(view.root.findAllByProps({ className: "runner-detail-heading" }).length, 0);
  } finally { await close(view); }
});

test("shared package sources remain available when the Runner catalog fails", async () => {
  const client = new Client(call => {
    if (call.path === "/api/runners") throw new Error("Runner catalog unavailable");
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RuntimeSettings client={client} onConfirm={noConfirm} />);
  try {
    assert.match(markup(view), /Runner catalog unavailable/);
    assert.ok(markup(view).includes(TEXT.settings.system.migrated.environments.sources));
    assert.equal(view.root.findByProps({ "aria-label": TEXT.settings.system.migrated.environments.pip }).props["data-value"], "upstream");
  } finally { await close(view); }
});

test("the setup poll pauses while an environment dialog is open", async () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: {
    clearInterval: (id: number) => { timers.delete(id); },
    setInterval: (fn: () => void) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
  } });
  const installing = { ...setup, state: "installing", phase: "downloading-provisioner",
    external: { readOnlyEnforced: true, supported: true } } as ScientificEnvironmentSetup;
  const client = new Client(call => {
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return installing;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return [];
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const environmentReads = () => client.calls.filter(call => call.path.endsWith("/environments")).length;
  const runTimers = async () => {
    await act(async () => {
      for (const timer of [...timers.values()]) await timer();
    });
  };
  try {
    assert.equal(timers.size, 1, "installing setup polls");
    const beforePoll = environmentReads();
    await runTimers();
    assert.ok(environmentReads() > beforePoll, "the poll refreshes the pane");

    await act(async () => { handler(button(view, TEXT.settings.system.migrated.environments.externalAdd), "onClick"); });
    assert.equal(timers.size, 0, "an open dialog clears the poll");
    const paused = environmentReads();
    await runTimers();
    assert.equal(environmentReads(), paused, "nothing refreshes under the dialog");

    const closeButton = view.root.findAllByProps({ "aria-label": TEXT.dialog.close })[0];
    assert.ok(closeButton, "the dialog has a close control");
    await act(async () => { handler(closeButton, "onClick"); });
    assert.equal(timers.size, 1, "closing the dialog resumes the poll");
    await runTimers();
    assert.ok(environmentReads() > paused, "the resumed poll refreshes again");
  } finally {
    await close(view);
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: previousWindow });
  }
});

proxyTest("proxy bypass add, cancel, failed save and delete preserve other addresses", async () => {
  const settings = proxy(); settings.noProxy = "localhost,.example.test";
  let fail = false;
  const client = new Client(call => {
    if (call.path === "/api/proxy/settings") {
      if (call.method === "PUT") {
        if (fail) throw new Error("BYPASS_SAVE_FAILED");
        Object.assign(settings, call.body);
      }
      return { ...settings };
    }
    if (call.path === "/api/web/settings") return web();
    if (call.path === "/api/mcp/sources") return [];
    if (call.path === "/api/mcp/proxy-policies") return { policies: {} };
    return {};
  });
  const view = await mount(<ProxySettings client={client} onConfirm={noConfirm} />);
  const text = TEXT.settings.system.migrated.proxy;
  const common = TEXT.settings.system.migrated.common;
  try {
    await act(async () => { handler(button(view, text.addBypass), "onClick"); });
    await act(async () => { handler(button(view, common.cancel), "onClick"); });
    assert.equal(writes(client).length, 0);
    await act(async () => { handler(button(view, text.addBypass), "onClick"); });
    await act(async () => { handler(view.root.findAllByType("input").find(node => node.props["aria-label"] === text.noProxy)!, "onChange", { target: { value: " new.example.test " } }); });
    fail = true;
    await act(async () => { handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.equal(view.root.findByType("form").findByProps({ role: "alert" }).children.join(""), "BYPASS_SAVE_FAILED");
    assert.equal(view.root.findAllByType("input").find(node => node.props["aria-label"] === text.noProxy)!.props.value, " new.example.test ");
    fail = false;
    await act(async () => { handler(view.root.findByType("form"), "onSubmit", { preventDefault() {} }); });
    assert.equal(settings.noProxy, "localhost,.example.test,new.example.test");
    assert.equal(view.root.findAllByType("form").length, 0);
    await act(async () => { handler(view.root.findByProps({ "aria-label": `.example.test · ${common.remove}` }), "onClick"); });
    assert.equal(settings.noProxy, "localhost,new.example.test");
    assert.equal(settings.defaultPolicy, "none");
  } finally { await close(view); }
});

test("a reload that removes the selected environment resumes the setup poll", async () => {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: {
    clearInterval: (id: number) => { timers.delete(id); },
    setInterval: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
  } });
  const installing = { ...setup, state: "installing", phase: "downloading-provisioner",
    external: { readOnlyEnforced: true, supported: true } } as ScientificEnvironmentSetup;
  const externalEnvironment = { id: "ext", name: "ext", kind: "external", language: "python",
    currentRevisionId: "rev", createdAt: "", updatedAt: "", external: {
      architecture: "x86_64", inputPath: "/tmp/ext", interpreterPath: "/tmp/ext/bin/python",
      platform: "linux", prefixPath: "/tmp/ext", provenanceId: "ext", pythonVersion: "3.12.4",
      installAuthorized: false, validation: { checkedAt: "", packages: [], status: "valid" },
    } } as Environment;
  let environments = [externalEnvironment];
  const client = new Client(call => {
    if (call.path === "/api/environment-source-settings") return { condaSource: "upstream", pipSource: "upstream" };
    if (call.path.endsWith("environment-setup")) return installing;
    if (call.path.endsWith("environment-revisions")) return [];
    if (call.path.endsWith("environments")) return environments;
    throw new Error(`Unexpected ${call.path}`);
  });
  const view = await mount(<RunnerEnvironmentPane client={client} runnerId="local" onConfirm={noConfirm} />);
  const runTimers = async () => { await act(async () => { for (const timer of [...timers.values()]) await timer(); }); };
  try {
    await act(async () => { handler(button(view, "ext"), "onClick"); });
    assert.equal(timers.size, 0, "the details dialog pauses the poll");
    environments = [];
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.common.refresh), "onClick"); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(timers.size, 1, "a reload without the selection re-arms the poll");
    const before = client.calls.filter(call => call.path.endsWith("/environments")).length;
    await runTimers();
    assert.ok(client.calls.filter(call => call.path.endsWith("/environments")).length > before);
    // The cleared id must stay cleared: a later catalog that contains it again
    // does not re-open the details dialog on its own.
    environments = [externalEnvironment];
    await act(async () => { handler(button(view, TEXT.settings.system.migrated.common.refresh), "onClick"); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(view.root.findAllByProps({ role: "dialog" }).length, 0, "no ghost dialog");
    assert.equal(timers.size, 1, "the poll stays armed");
  } finally {
    await close(view);
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: previousWindow });
  }
});
