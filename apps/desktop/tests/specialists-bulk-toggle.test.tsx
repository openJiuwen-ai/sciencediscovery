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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import type { ApiClient } from "../src/api/client.js";
import type { Specialist } from "../src/api/types.js";
import { TEXT } from "../src/text.js";
import { SpecialistsSettings } from "../src/views/settings/system/Specialists.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const labels = TEXT.settings.system.specialists;

function specialist(id: string, name: string, enabled = true): Specialist {
  return {
    capabilityAccess: "all",
    connectorIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    description: `${name} description`,
    enabled,
    enabledSkillIds: [],
    id,
    instructions: `Instructions for ${name}`,
    name,
    runtime: { kind: "native" },
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

type Call = { body?: Record<string, unknown>; method: string; path: string };

function fakeClient(initial: Specialist[], failingIds: ReadonlySet<string> = new Set()) {
  let records = initial.map((item) => ({ ...item }));
  const calls: Call[] = [];
  const client = {
    request: async (path: string, init?: { body?: string; method?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ body, method, path });
      if (path === "/api/specialists" && method === "GET") return records.map((item) => ({ ...item }));
      if (path === "/api/connectors" && method === "GET") return [];
      if (path === "/api/skills" && method === "GET") return [];
      if (method === "PUT" && path.startsWith("/api/specialists/")) {
        const id = decodeURIComponent(path.split("/").at(-1)!);
        if (failingIds.has(id)) throw new Error(`HTTP 500 updating ${id}`);
        const saved = { ...records.find((item) => item.id === id)!, ...body };
        records = records.map((item) => item.id === id ? saved : item);
        return saved;
      }
      throw new Error(`unmocked ${method} ${path}`);
    },
  };
  return {
    asClient: () => client as unknown as ApiClient,
    calls,
    reads: () => calls.filter((call) => call.method === "GET" && call.path === "/api/specialists").length,
    records: () => records,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mount(client: ApiClient): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<SpecialistsSettings client={client} onConfirm={() => {}} />); });
  await act(async () => { await settle(); });
  return renderer;
}

function text(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.props["aria-hidden"] ? "" : node.children.map((child) => text(child)).join("");
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = root.findAll((node) => node.type === "button" && text(node).trim() === label);
  assert.ok(found.length > 0, `no button labelled ${label}`);
  return found[0]!;
}

function switchFor(root: ReactTestInstance, name: string): ReactTestInstance {
  return root.findAll((node) => node.type === "button" && node.props.role === "switch"
    && node.props["aria-label"] === `${name} · ${labels.enabled}`)[0]!;
}

test("bulk disable keeps updating after the first specialist fails and reports only the failed name", async () => {
  const api = fakeClient(
    [specialist("custom-a", "甲专家"), specialist("custom-b", "乙专家"), specialist("custom-c", "丙专家")],
    new Set(["custom-a"]),
  );
  const renderer = await mount(api.asClient());
  try {
    assert.equal(api.reads(), 1, "mount reads the list once");
    await act(async () => {
      button(renderer.root, TEXT.settings.disableAll).props.onClick();
      await settle();
    });

    assert.deepEqual(
      api.calls.filter((call) => call.method === "PUT").map((call) => [call.path, call.body]),
      [
        ["/api/specialists/custom-a", { enabled: false }],
        ["/api/specialists/custom-b", { enabled: false }],
        ["/api/specialists/custom-c", { enabled: false }],
      ],
      "a failed first PUT must not stop the remaining targets from being updated",
    );
    assert.equal(api.reads(), 2, "the list is reloaded exactly once after the bulk run");
    assert.deepEqual(
      api.records().map((item) => [item.name, item.enabled]),
      [["甲专家", true], ["乙专家", false], ["丙专家", false]],
      "successful writes stay saved while the failed specialist keeps its old state",
    );

    const alert = renderer.root.findAll((node) => node.props.role === "alert").map((node) => text(node)).join(" ");
    assert.ok(alert.includes(labels.bulkFailed("甲专家")), "the alert names the failed specialist with retry guidance");
    assert.ok(!alert.includes("乙专家") && !alert.includes("丙专家"), "the alert names a specialist that actually saved");
    assert.equal(switchFor(renderer.root, "甲专家").props["aria-checked"], true);
    assert.equal(switchFor(renderer.root, "乙专家").props["aria-checked"], false);
    assert.equal(switchFor(renderer.root, "丙专家").props["aria-checked"], false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("a fully successful bulk enable shows no error notice", async () => {
  const api = fakeClient([
    specialist("custom-a", "甲专家", false),
    specialist("custom-b", "乙专家", false),
  ]);
  const renderer = await mount(api.asClient());
  try {
    await act(async () => {
      button(renderer.root, TEXT.settings.enableAll).props.onClick();
      await settle();
    });

    assert.deepEqual(
      api.calls.filter((call) => call.method === "PUT").map((call) => [call.path, call.body]),
      [
        ["/api/specialists/custom-a", { enabled: true }],
        ["/api/specialists/custom-b", { enabled: true }],
      ],
    );
    assert.equal(api.reads(), 2, "the list is reloaded exactly once after the bulk run");
    assert.equal(renderer.root.findAll((node) => node.props.role === "alert").length, 0, "no alert appears when every write succeeds");
    assert.equal(switchFor(renderer.root, "甲专家").props["aria-checked"], true);
    assert.equal(switchFor(renderer.root, "乙专家").props["aria-checked"], true);
  } finally {
    await act(async () => renderer.unmount());
  }
});
