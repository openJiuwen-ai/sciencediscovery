// Copyright (C) 2026 Huawei Technologies Co., Ltd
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
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { Specialist } from "../src/api/types.js";
import { SpecialistsSettings } from "../src/views/settings/system/Specialists.js";
import { TEXT } from "../src/text.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

function specialist(patch: Partial<Specialist> & Pick<Specialist, "id" | "name">): Specialist {
  return {
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    description: "说明",
    enabled: true,
    enabledSkillIds: [],
    instructions: "按既定流程处理。",
    runtime: { kind: "native" },
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  } as Specialist;
}

type Call = { body?: Record<string, unknown>; method: string; path: string };

function fakeClient(initial: Specialist[]) {
  let records = initial.map((item) => ({ ...item }));
  const calls: Call[] = [];
  const client = {
    request: async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string"
        ? JSON.parse(init.body) as Record<string, unknown>
        : undefined;
      calls.push({ body, method, path });
      if (path === "/api/specialists" && method === "GET") return records as unknown as T;
      if (path === "/api/connectors") return [] as unknown as T;
      if (path === "/api/skills") return [] as unknown as T;
      if (method === "PUT" && path.startsWith("/api/specialists/")) {
        const id = decodeURIComponent(path.slice("/api/specialists/".length));
        const current = records.find((item) => item.id === id);
        if (!current) throw new Error(`unknown specialist: ${id}`);
        const saved = { ...current, ...body } as Specialist;
        records = records.map((item) => item.id === id ? saved : item);
        return saved as unknown as T;
      }
      throw new Error(`unmocked ${method} ${path}`);
    },
  } as unknown as ApiClient;
  return { calls, client, records: () => records };
}

async function flush(times = 16): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function mount(client: ApiClient): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<SpecialistsSettings client={client} onConfirm={() => {}} />);
  });
  await act(async () => { await flush(); });
  return renderer;
}

function textContent(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map((child) => textContent(child)).join("");
}

function bulkButton(root: ReactTestInstance, label: string): ReactTestInstance {
  const node = root.findAllByType("button").find((button) =>
    String(button.props.className ?? "").split(" ").includes("bulk-button")
    && textContent(button) === label);
  assert.ok(node, `missing bulk button: ${label}`);
  return node;
}

function sourceTab(root: ReactTestInstance, label: string): ReactTestInstance {
  const node = root.findAll((item) => item.props.role === "tab" && textContent(item).startsWith(label))[0];
  assert.ok(node, `missing source tab: ${label}`);
  return node;
}

function searchBox(root: ReactTestInstance): ReactTestInstance {
  return root.findByProps({ "aria-label": TEXT.settings.system.specialists.search });
}

async function click(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onClick();
    await flush();
  });
}

async function typeQuery(root: ReactTestInstance, value: string): Promise<void> {
  await act(async () => {
    searchBox(root).props.onChange({ target: { value } });
    await flush();
  });
}

function puts(fake: ReturnType<typeof fakeClient>): Call[] {
  return fake.calls.filter((call) => call.method === "PUT");
}

test("My specialists tab scopes Disable all and Enable all to the visible custom roles", async () => {
  const copy = TEXT.settings.system.specialists;
  const fake = fakeClient([
    specialist({ id: "custom-1", name: "晶体专家", description: "读晶体结构", enabled: true }),
    specialist({ id: "builtin-1", name: "内置图表专家", description: "画图表", enabled: true, builtIn: true }),
  ]);
  const renderer = await mount(fake.client);
  try {
    await click(sourceTab(renderer.root, copy.mine));
    assert.equal(bulkButton(renderer.root, TEXT.settings.enableAll).props.disabled, true,
      "Enable all should be disabled when every visible role is already enabled");
    assert.equal(bulkButton(renderer.root, TEXT.settings.disableAll).props.disabled, false);

    await click(bulkButton(renderer.root, TEXT.settings.disableAll));
    assert.deepEqual(puts(fake), [
      { body: { enabled: false }, method: "PUT", path: "/api/specialists/custom-1" },
    ], "Disable all touched a specialist outside My specialists");
    assert.equal(fake.records().find((item) => item.id === "custom-1")?.enabled, false);
    assert.equal(fake.records().find((item) => item.id === "builtin-1")?.enabled, true);

    assert.equal(bulkButton(renderer.root, TEXT.settings.enableAll).props.disabled, false);
    assert.equal(bulkButton(renderer.root, TEXT.settings.disableAll).props.disabled, true);
    await click(bulkButton(renderer.root, TEXT.settings.enableAll));
    assert.deepEqual(puts(fake), [
      { body: { enabled: false }, method: "PUT", path: "/api/specialists/custom-1" },
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/custom-1" },
    ], "Enable all touched a specialist outside My specialists");
    assert.equal(fake.records().find((item) => item.id === "builtin-1")?.enabled, true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("search filters both bulk actions and their button states to matching roles", async () => {
  const copy = TEXT.settings.system.specialists;
  const fake = fakeClient([
    specialist({ id: "alpha", name: "Alpha 晶体", description: "读取晶体结构", enabled: false }),
    specialist({ id: "beta", name: "Beta 文献", description: "检索文献", enabled: false }),
    specialist({ id: "official", name: "Official Chart", description: "图表", enabled: true, builtIn: true }),
  ]);
  const renderer = await mount(fake.client);
  try {
    await typeQuery(renderer.root, "ALPHA");
    assert.equal(bulkButton(renderer.root, TEXT.settings.enableAll).props.disabled, false);
    assert.equal(bulkButton(renderer.root, TEXT.settings.disableAll).props.disabled, true,
      "Disable all should ignore enabled roles hidden by search");
    await click(bulkButton(renderer.root, TEXT.settings.enableAll));
    assert.deepEqual(puts(fake), [
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/alpha" },
    ], "Enable all touched a role hidden by search");
    assert.equal(fake.records().find((item) => item.id === "beta")?.enabled, false);
    assert.equal(fake.records().find((item) => item.id === "official")?.enabled, true);

    await typeQuery(renderer.root, "beta");
    await click(bulkButton(renderer.root, TEXT.settings.enableAll));
    assert.deepEqual(puts(fake), [
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/alpha" },
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/beta" },
    ], "Enable all touched a role hidden by the new search");

    await typeQuery(renderer.root, "晶体");
    assert.equal(bulkButton(renderer.root, TEXT.settings.enableAll).props.disabled, true);
    assert.equal(bulkButton(renderer.root, TEXT.settings.disableAll).props.disabled, false);
    await click(bulkButton(renderer.root, TEXT.settings.disableAll));
    assert.deepEqual(puts(fake), [
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/alpha" },
      { body: { enabled: true }, method: "PUT", path: "/api/specialists/beta" },
      { body: { enabled: false }, method: "PUT", path: "/api/specialists/alpha" },
    ], "Disable all touched a role hidden by search");
    assert.equal(fake.records().find((item) => item.id === "beta")?.enabled, true);
    assert.equal(fake.records().find((item) => item.id === "official")?.enabled, true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("no visible search results disable both bulk buttons and send no writes", async () => {
  const fake = fakeClient([
    specialist({ id: "custom-1", name: "晶体专家", description: "读晶体结构", enabled: true }),
    specialist({ id: "builtin-1", name: "内置图表专家", description: "画图表", enabled: false, builtIn: true }),
  ]);
  const renderer = await mount(fake.client);
  try {
    await typeQuery(renderer.root, "missing-no-match");
    const enable = bulkButton(renderer.root, TEXT.settings.enableAll);
    const disable = bulkButton(renderer.root, TEXT.settings.disableAll);
    assert.equal(enable.props.disabled, true, "Enable all should be disabled with no visible target");
    assert.equal(disable.props.disabled, true, "Disable all should be disabled with no visible target");
    assert.ok(JSON.stringify(renderer.toJSON()).includes(TEXT.settings.system.specialists.noResults));

    await click(enable);
    await click(disable);
    assert.deepEqual(puts(fake), [], "a bulk action wrote despite having no visible target");
  } finally {
    await act(async () => renderer.unmount());
  }
});
