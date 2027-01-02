// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

// #2925: busy is React state, so two clicks dispatched in the same tick both
// enter the handler before the re-render disables the buttons. The guard has to
// be synchronous (a ref), checked at handler entry and released in `finally`.
import React from "react";
import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { ModelForm } from "../src/views/ModelForm.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
// The desktop suite has no DOM; react-test-renderer's act needs this flag.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const noop = () => undefined;
const SUBMIT = "save";

interface Pending {
  path: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** Records every request and lets a case decide when each one answers. */
function deferredClient() {
  const calls: Array<{ init?: RequestInit; path: string }> = [];
  const pending: Pending[] = [];
  const client = {
    request: (path: string, init?: RequestInit) => {
      calls.push({ init, path });
      return new Promise((resolve, reject) => {
        pending.push({ path, resolve, reject });
      });
    },
  } as unknown as ApiClient;
  const settle = async (byPath: (path: string, init?: RequestInit) => unknown) => {
    for (let guard = 0; guard < 50 && pending.length > 0; guard++) {
      const next = pending.shift()!;
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        next.resolve(byPath(next.path, calls.find((call) => call.path === next.path)?.init));
        await Promise.resolve();
      });
    }
  };
  /** Rejects every request still waiting, so the guard's failure path runs. */
  const fail = async (reason: unknown) => {
    for (let guard = 0; guard < 50 && pending.length > 0; guard++) {
      const next = pending.shift()!;
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        next.reject(reason);
        await Promise.resolve();
      });
    }
  };
  return { calls, client, fail, pending, settle };
}

const provider = {
  apiProtocol: "openai-chat-completions",
  apiVariant: "openai",
  baseUrl: "http://127.0.0.1:9/v1",
  createdAt: new Date().toISOString(),
  id: "provider-1",
  modelDiscovery: "openai-models",
  name: "Custom",
  presetId: null,
  proxyPolicy: "inherit",
  updatedAt: new Date().toISOString(),
};

const profile = {
  createdAt: new Date().toISOString(),
  id: "profile-1",
  model: "deepseek-chat",
  name: "deepseek-chat",
  providerId: "provider-1",
  updatedAt: new Date().toISOString(),
};

const okTest = {
  category: "reachable",
  latencyMs: 12,
  message: "ok",
  ok: true,
  testedAt: new Date().toISOString(),
};

const settings = {
  effective: {},
  overrides: { modelId: "profile-1" },
  sources: {},
};

function answer(path: string): unknown {
  if (path === "/api/providers") return provider;
  if (path === "/api/providers/provider-1/models") return profile;
  if (path === "/api/models/profile-1/test") return okTest;
  if (path === "/api/providers/test-connection") return okTest;
  if (path === "/api/providers/preview-models") return { fetchedAt: new Date().toISOString(), models: [{ id: "deepseek-chat" }], source: "remote" };
  if (path === "/api/settings") return settings;
  throw new Error(`unexpected request: ${path}`);
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function field(view: ReactTestRenderer, labelText: string): ReactTestInstance {
  const label = view.root.findAllByType("label")
    .find((node) => {
      const said = textOf(node);
      return said === labelText || said.startsWith(labelText);
    });
  assert.ok(label, `the form draws the ${labelText} label`);
  const linked = label.findAllByType("input")[0]
    ?? (typeof label.props["htmlFor"] === "string"
      ? view.root.findAllByType("input").find((input) => input.props["id"] === label.props["htmlFor"])
      : undefined);
  assert.ok(linked, `the form draws the ${labelText} field`);
  return linked;
}

async function typeModelName(view: ReactTestRenderer, value: string) {
  const input = view.root.findAllByType("input").find((node) => node.props["role"] === "combobox");
  assert.ok(input, "the form draws the model-name combobox");
  await act(async () => {
    input.props["onChange"]({ target: { value } });
  });
}

async function type(view: ReactTestRenderer, labelText: string, value: string) {
  const input = field(view, labelText);
  await act(async () => {
    input.props["onChange"]({ target: { value } });
  });
}

function button(view: ReactTestRenderer, text: string): ReactTestInstance {
  const found = view.root.findAllByType("button").find((node) => node.children.join("") === text);
  assert.ok(found, `the form draws the ${text} button`);
  return found;
}

async function mountForm(client: ApiClient): Promise<ReactTestRenderer> {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(ModelForm, {
      client,
      onConfigured: noop,
      onProvidersChanged: noop,
      presets: [],
      providers: [],
      submitLabel: SUBMIT,
    }));
  });
  await type(view, TEXT.wizard.provider.baseUrl, "http://127.0.0.1:9/v1");
  await type(view, TEXT.wizard.provider.apiKey, "sk-test");
  await typeModelName(view, "deepseek-chat");
  return view;
}

const countPath = (calls: Array<{ path: string }>, path: string) =>
  calls.filter((call) => call.path === path).length;

describe("ModelForm same-tick double click", { skip: false }, () => {
  it("writes one provider and one model when 保存 is clicked twice in the same tick", async () => {
    const { calls, client, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const save = button(view, SUBMIT);
      await act(async () => {
        save.props["onClick"]();
        save.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers"), 1, "one POST /api/providers");
      assert.equal(countPath(calls, "/api/providers/provider-1/models"), 1, "one POST /api/providers/<id>/models");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("probes once when 测试 is clicked twice in the same tick", async () => {
    const { calls, client, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const test = button(view, TEXT.settings.model.test);
      await act(async () => {
        test.props["onClick"]();
        test.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 1, "one POST /api/providers/test-connection");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("lists models once when the refresh button is clicked twice in the same tick", async () => {
    const { calls, client, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const refresh = view.root.findAllByType("button")
        .find((node) => String(node.props["title"] ?? "") === TEXT.wizard.provider.fetchHint);
      assert.ok(refresh, "the form draws the refresh-listing button");
      await act(async () => {
        refresh.props["onClick"]();
        refresh.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/preview-models"), 1, "one POST /api/providers/preview-models");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("sends a second probe once the first one has finished", async () => {
    const { calls, client, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const test = button(view, TEXT.settings.model.test);
      await act(async () => {
        test.props["onClick"]();
        test.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 1, "the same-tick second click is suppressed");

      const retest = button(view, TEXT.settings.model.test);
      await act(async () => {
        retest.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 2, "the guard is released after completion");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("sends a second probe once the first one has failed", async () => {
    const { calls, client, fail, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const test = button(view, TEXT.settings.model.test);
      await act(async () => {
        test.props["onClick"]();
      });
      await fail(new Error("connection refused"));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 1, "the first probe was sent");

      const retry = button(view, TEXT.settings.model.test);
      await act(async () => {
        retry.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 2, "the guard is released after a failure");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("runs 测试 then 保存 in the same mount after the probe releases", async () => {
    const { calls, client, settle } = deferredClient();
    const view = await mountForm(client);
    try {
      const test = button(view, TEXT.settings.model.test);
      await act(async () => {
        test.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers/test-connection"), 1, "one probe");

      const save = button(view, SUBMIT);
      await act(async () => {
        save.props["onClick"]();
      });
      await settle((path) => answer(path));
      assert.equal(countPath(calls, "/api/providers"), 1, "one POST /api/providers after the probe");
      assert.equal(countPath(calls, "/api/providers/provider-1/models"), 1, "one model write after the probe");
    } finally {
      await act(async () => view.unmount());
    }
  });
});
