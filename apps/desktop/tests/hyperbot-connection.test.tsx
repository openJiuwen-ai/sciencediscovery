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
import { renderToStaticMarkup } from "react-dom/server";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import type { HyperbotConnectionPatch, HyperbotConnectionStatus } from "../src/api/hyperbot.js";
import { getHyperbotConnection, updateHyperbotConnection } from "../src/api/hyperbot.js";
import { ApiClient } from "../src/api/client.js";
import { setLanguage, TEXT } from "../src/text.js";
import { HyperbotSetupScreen } from "../src/views/HyperbotSetupScreen.js";
import { HyperbotSettings } from "../src/views/settings/HyperbotSettings.js";
import { StubClient, json } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "document", {
  configurable: true,
  writable: true,
  value: { addEventListener() {}, documentElement: { lang: "" }, removeEventListener() {} },
});
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

afterEach(() => setLanguage("en"));

type Call = { body?: unknown; method: string; path: string };
class Client extends ApiClient {
  calls: Call[] = [];
  constructor(readonly handle: (call: Call) => unknown | Promise<unknown>) { super(""); }
  override async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const call: Call = {
      path,
      method: init.method ?? "GET",
      ...(init.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
    };
    this.calls.push(call);
    return await this.handle(call) as T;
  }
}

const unconfigured: HyperbotConnectionStatus = {
  enabled: true,
  configured: false,
  missing: ["url", "token", "modelRoute", "model"],
  source: null,
  hasToken: false,
  hasGatewayToken: false,
};

function markup(view: ReactTestRenderer): string {
  return JSON.stringify(view.toJSON());
}

function handler(node: ReactTestInstance, event: string, ...args: unknown[]) {
  const fn = node.props[event];
  assert.equal(typeof fn, "function");
  return (fn as (...values: unknown[]) => unknown)(...args);
}

async function mount(element: React.ReactElement): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(element); });
  await act(async () => { for (let tick = 0; tick < 8; tick += 1) await Promise.resolve(); });
  assert.ok(view);
  return view;
}

test("the settings page displays a managed connection without an editable form", async () => {
  const client = new Client(() => ({
    ...unconfigured,
    configured: true,
    managed: true,
    missing: [],
    source: "env",
    url: "http://127.0.0.1:30857",
    hasToken: true,
    hasGatewayToken: true,
  }));
  const view = await mount(<HyperbotSettings client={client} />);

  assert.ok(markup(view).includes(TEXT.settings.system.hyperbot.managed));
  assert.ok(markup(view).includes(TEXT.settings.system.hyperbot.statusConnected));
  assert.equal(view.root.findAllByType("input").length, 0);
  assert.equal(view.root.findAllByType("button").length, 0);
  assert.deepEqual(client.calls, [{ method: "GET", path: "/api/hyperbot/connection" }]);
  await act(async () => view.unmount());
});

test("the settings page lists the missing fields and saves the connection", async () => {
  setLanguage("zh-CN");
  let status: HyperbotConnectionStatus = { ...unconfigured };
  const client = new Client(call => {
    if (call.method === "PUT") {
      status = { ...status, configured: true, missing: [], source: "file", hasToken: true, url: "https://hyperbot.example.test" };
      return status;
    }
    return status;
  });
  const view = await mount(<HyperbotSettings client={client} />);
  const text = TEXT.settings.system.hyperbot;
  try {
    assert.ok(markup(view).includes(text.statusMissing));
    assert.ok(markup(view).includes("SCIENCE_AGENT_HYPERBOT_URL"), "the missing fields are named");
    assert.ok(markup(view).includes(text.tokenAbsent));

    await act(async () => {
      handler(view.root.findByProps({ "aria-label": text.url }), "onChange", { target: { value: "https://hyperbot.example.test" } });
      handler(view.root.findByProps({ "aria-label": text.token }), "onChange", { target: { value: "science-hyperbot-fixture-token" } });
      handler(view.root.findByProps({ "aria-label": text.modelRoute }), "onChange", { target: { value: "science-text" } });
      handler(view.root.findByProps({ "aria-label": text.model }), "onChange", { target: { value: "fixture-model" } });
    });
    const save = view.root.findAllByType("button").find(node => node.children.includes(text.save));
    assert.ok(save);
    await act(async () => { handler(save, "onClick"); });
    await act(async () => { for (let tick = 0; tick < 8; tick += 1) await Promise.resolve(); });

    const put = client.calls.find(call => call.method === "PUT");
    assert.ok(put);
    assert.equal(put.path, "/api/hyperbot/connection");
    assert.deepEqual(put.body, {
      url: "https://hyperbot.example.test",
      token: "science-hyperbot-fixture-token",
      modelRoute: "science-text",
      model: "fixture-model",
      gatewayToken: null,
      botId: null,
      toolCatalog: null,
      unlimitedModelTurns: false,
    });
    assert.ok(markup(view).includes(text.statusConnected));
    // The saved secret is never echoed back into the form.
    assert.ok(!markup(view).includes("science-hyperbot-fixture-token"));
    assert.ok(markup(view).includes(text.tokenStored));
  } finally {
    await act(async () => view.unmount());
  }
});

test("the settings page says the connection is not used on another backend", async () => {
  setLanguage("en");
  const view = await mount(<HyperbotSettings client={new Client(() => ({ ...unconfigured, enabled: false }))} />);
  try {
    assert.ok(markup(view).includes(TEXT.settings.system.hyperbot.unsupported));
  } finally {
    await act(async () => view.unmount());
  }
});

test("the first-run guide is actionable and lists exactly what is missing", () => {
  setLanguage("zh-CN");
  const html = renderToStaticMarkup(
    <HyperbotSetupScreen
      client={new StubClient().asClient()}
      onConfigured={() => undefined}
      onOpenSettings={() => undefined}
      onSkip={() => undefined}
      status={{ missing: ["url", "token", "modelRoute", "model"] }}
    />,
  );
  assert.ok(html.includes(TEXT.boot.hyperbotTitle));
  assert.ok(html.includes(TEXT.boot.hyperbotBody));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_URL"));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_TOKEN"));
  assert.ok(html.includes("SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE"));
  assert.ok(html.includes("GATEWAY_TOKEN"));
  assert.ok(html.includes(TEXT.boot.hyperbotSave));
  assert.ok(html.includes(TEXT.boot.hyperbotLater), "the reader can continue without a connection");
  assert.ok(html.includes(TEXT.boot.hyperbotOpenSettings));
  // The guide explains the failure it replaced instead of only offering Retry.
  assert.ok(!html.includes(TEXT.boot.retry));
});

test("the connection client uses the documented routes and a token-only field set", async () => {
  const client = new StubClient();
  client.reply({ ...unconfigured });
  assert.deepEqual(await getHyperbotConnection(client.asClient()), unconfigured);
  assert.equal(client.calls[0]?.path, "/api/hyperbot/connection");

  const patch: HyperbotConnectionPatch = { url: "https://hyperbot.example.test", token: "science-hyperbot-fixture-token" };
  client.reply({ ...unconfigured, url: patch.url, hasToken: true, missing: ["modelRoute", "model"] });
  const saved = await updateHyperbotConnection(client.asClient(), patch);
  assert.equal(client.calls[1]?.path, "/api/hyperbot/connection");
  assert.equal(client.calls[1]?.init.method, "PUT");
  assert.deepEqual(json(client.calls[1]!), patch);
  assert.deepEqual(saved.missing, ["modelRoute", "model"]);
});

test("clearing connection fields preserves secrets until removal is explicitly selected", async () => {
  const status = { ...unconfigured, url: "https://hyperbot.example.test", modelRoute: "route", model: "model", hasToken: true, hasGatewayToken: true };
  const client = new Client(() => status);
  const view = await mount(<HyperbotSettings client={client} />);
  const text = TEXT.settings.system.hyperbot;
  const save = async () => {
    const button = view.root.findAllByType("button").find(node => node.children.includes(text.save));
    assert.ok(button);
    await act(async () => { handler(button, "onClick"); });
    return client.calls.findLast(call => call.method === "PUT")?.body as HyperbotConnectionPatch;
  };
  try {
    await act(async () => {
      for (const label of [text.url, text.modelRoute, text.model]) {
        handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: " " } });
      }
    });
    const cleared = await save();
    assert.equal(cleared.url, null);
    assert.equal(cleared.modelRoute, null);
    assert.equal(cleared.model, null);
    assert.ok(!("token" in cleared) && !("gatewayToken" in cleared));
    const controls = view.root.findAllByType("input").filter(node => node.props.type === "checkbox");
    assert.equal(controls.length, 2);
    await act(async () => {
      for (const control of controls) handler(control, "onChange", { target: { checked: true } });
    });
    const removed = await save();
    assert.equal(removed.token, null);
    assert.equal(removed.gatewayToken, null);
  } finally { await act(async () => view.unmount()); }
});

const savedCatalog: HyperbotConnectionStatus = {
  ...unconfigured,
  configured: true,
  missing: [],
  source: "file",
  hasToken: true,
  hasGatewayToken: false,
  url: "https://hyperbot.example.test",
  modelRoute: "science-text",
  model: "fixture-model",
  toolCatalog: { id: "science-tools", version: "1" },
};

async function clickSave(view: ReactTestRenderer, label: string): Promise<void> {
  const button = view.root.findAllByType("button").find(node => node.children.includes(label));
  assert.ok(button);
  await act(async () => { handler(button, "onClick"); });
  await act(async () => { for (let tick = 0; tick < 8; tick += 1) await Promise.resolve(); });
}

for (const scenario of [
  { clear: "version", locale: "en" as const, name: "catalog version cleared" },
  { clear: "id", locale: "zh-CN" as const, name: "catalog ID cleared" },
] as const) {
  test(`a half-filled tool catalog (${scenario.name}) blocks save and keeps the saved catalog`, async () => {
    setLanguage(scenario.locale);
    const client = new Client(() => savedCatalog);
    const view = await mount(<HyperbotSettings client={client} />);
    const text = TEXT.settings.system.hyperbot;
    try {
      const label = scenario.clear === "id" ? text.toolCatalogId : text.toolCatalogVersion;
      await act(async () => {
        handler(view.root.findByProps({ "aria-label": label }), "onChange", { target: { value: " " } });
      });
      await clickSave(view, text.save);

      assert.equal(client.calls.filter(call => call.method === "PUT").length, 0, "no PUT may erase the saved catalog");
      assert.equal(client.calls.filter(call => call.method === "GET").length, 1, "the saved status was not reloaded");
      assert.ok(view.root.findAll(node => node.props.role === "alert").length > 0, "the form shows an inline alert");
      assert.ok(markup(view).includes(text.toolCatalogIncomplete), "the alert explains both catalog fields are needed");
      assert.ok(markup(view).includes(text.statusConnected), "the saved connection stays visible");
      assert.equal(view.root.findByProps({ "aria-label": text.toolCatalogId }).props.value, scenario.clear === "id" ? " " : "science-tools");
      assert.equal(view.root.findByProps({ "aria-label": text.toolCatalogVersion }).props.value, scenario.clear === "version" ? " " : "1");
    } finally {
      await act(async () => view.unmount());
    }
  });
}

test("saving without editing a saved complete tool catalog sends it unchanged", async () => {
  setLanguage("en");
  const client = new Client(call => call.method === "PUT" ? savedCatalog : savedCatalog);
  const view = await mount(<HyperbotSettings client={client} />);
  const text = TEXT.settings.system.hyperbot;
  try {
    await clickSave(view, text.save);
    const put = client.calls.find(call => call.method === "PUT");
    assert.ok(put);
    assert.deepEqual((put.body as HyperbotConnectionPatch).toolCatalog, { id: "science-tools", version: "1" });
    assert.ok(!markup(view).includes(text.toolCatalogIncomplete));
  } finally {
    await act(async () => view.unmount());
  }
});

test("a complete tool catalog edited in the form is saved as an id and version pair", async () => {
  setLanguage("en");
  const updated = { ...savedCatalog, toolCatalog: { id: "science-tools-v2", version: "2" } };
  const client = new Client(call => call.method === "PUT" ? updated : savedCatalog);
  const view = await mount(<HyperbotSettings client={client} />);
  const text = TEXT.settings.system.hyperbot;
  try {
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": text.toolCatalogId }), "onChange", { target: { value: " science-tools-v2 " } });
      handler(view.root.findByProps({ "aria-label": text.toolCatalogVersion }), "onChange", { target: { value: " 2 " } });
    });
    await clickSave(view, text.save);
    const put = client.calls.find(call => call.method === "PUT");
    assert.ok(put);
    assert.deepEqual((put.body as HyperbotConnectionPatch).toolCatalog, { id: "science-tools-v2", version: "2" });
    assert.ok(!markup(view).includes(text.toolCatalogIncomplete));
  } finally {
    await act(async () => view.unmount());
  }
});

test("clearing both catalog fields intentionally removes the saved tool catalog", async () => {
  setLanguage("en");
  const cleared = { ...savedCatalog };
  delete cleared.toolCatalog;
  const client = new Client(call => call.method === "PUT" ? cleared : savedCatalog);
  const view = await mount(<HyperbotSettings client={client} />);
  const text = TEXT.settings.system.hyperbot;
  try {
    await act(async () => {
      handler(view.root.findByProps({ "aria-label": text.toolCatalogId }), "onChange", { target: { value: " " } });
      handler(view.root.findByProps({ "aria-label": text.toolCatalogVersion }), "onChange", { target: { value: " " } });
    });
    await clickSave(view, text.save);
    const put = client.calls.find(call => call.method === "PUT");
    assert.ok(put);
    assert.equal((put.body as HyperbotConnectionPatch).toolCatalog, null);
    assert.ok(!markup(view).includes(text.toolCatalogIncomplete));
  } finally {
    await act(async () => view.unmount());
  }
});
