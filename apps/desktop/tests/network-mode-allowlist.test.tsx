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

/**
 * Issue #1399: picking 无网络 used to send `allowedDomains: []` and blank the
 * box, so a hand-written allowlist was erased by a mode the service accepts
 * with domains attached (`services/api/src/store/sandbox-network.ts` forbids
 * them only for `open`). These cases press the real pills and assert on the
 * bodies the page sends, because the defect was in what it wrote, not in what
 * it rendered.
 */

import React from "react";
import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiClient } from "../src/api/client.js";
import type { SandboxNetworkMode, SandboxNetworkSettings } from "../src/api/types.js";
import type { ConfirmRequest } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { NetworkSettings } from "../src/views/settings/NetworkSettings.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const sandbox = TEXT.settings.network.sandbox;
const savedDomains = ["example.org", "*.example.org:443"];

type Call = { body: unknown; method: string; path: string };

/** The page reads on mount and after every write, so the stub has to answer
 *  GET with whatever the last PUT stored — the same round trip the service
 *  performs, including the part where it keeps `none` with its domains. */
class Client extends ApiClient {
  calls: Call[] = [];
  /** How many of the next GETs fail. The page keeps the value it already had,
   *  which is what leaves a refetch unable to answer a press. */
  failGets = 0;
  /** A message makes the next PUT fail with it. */
  rejectNextPut?: string;
  constructor(public settings: SandboxNetworkSettings) {
    super("");
  }
  override async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const call: Call = {
      body: init.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
      method: init.method ?? "GET",
      path,
    };
    this.calls.push(call);
    if (call.method === "PUT") {
      const rejection = this.rejectNextPut;
      if (rejection !== undefined) {
        this.rejectNextPut = undefined;
        throw new Error(rejection);
      }
      this.settings = call.body as SandboxNetworkSettings;
    }
    if (call.method === "GET" && this.failGets > 0) {
      this.failGets -= 1;
      throw new Error("settings read failed");
    }
    return this.settings as T;
  }
}

function settings(mode: SandboxNetworkMode = "domain-allowlist"): SandboxNetworkSettings {
  return {
    allowPrivateNetwork: false,
    allowedDomains: [...savedDomains],
    egressProxyPolicy: "inherit",
    mode,
  };
}

function openSettings(): SandboxNetworkSettings {
  return { ...settings("open"), allowedDomains: [] };
}

const puts = (client: Client) =>
  client.calls.filter((call) => call.method === "PUT").map((call) => call.body as SandboxNetworkSettings);

async function flush(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function mount(client: Client, onConfirm: (request: ConfirmRequest) => void = () => {}) {
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(<NetworkSettings client={client} onConfirm={onConfirm} toast={() => {}} />);
  });
  assert.ok(view, "NetworkSettings did not mount");
  return view;
}

function pill(view: ReactTestRenderer, label: string): ReactTestInstance {
  return view.root.findByProps({ "aria-label": label });
}
async function press(node: ReactTestInstance) {
  await act(async () => { await node.props.onClick(); await flush(); });
}

test("none preserves saved domains and selecting allowlist restores them", async () => {
  const client = new Client(settings());
  const view = await mount(client);
  try {
    await press(pill(view, sandbox.modeNone));
    assert.deepEqual(client.settings.allowedDomains, savedDomains);
    await press(pill(view, sandbox.modeAllowlist));
    assert.equal(client.settings.mode, "domain-allowlist");
    assert.deepEqual(client.settings.allowedDomains, savedDomains);
  } finally { await act(async () => view.unmount()); }
});

test("open requires confirmation and clears domains only after acceptance", async () => {
  const client = new Client(settings());
  const confirms: ConfirmRequest[] = [];
  const view = await mount(client, request => confirms.push(request));
  try {
    await press(pill(view, sandbox.modeOpen));
    assert.equal(puts(client).length, 0);
    assert.equal(confirms.length, 1);
    await act(async () => { await confirms[0]!.onAccept(); await flush(); });
    assert.equal(client.settings.mode, "open");
    assert.deepEqual(client.settings.allowedDomains, []);
  } finally { await act(async () => view.unmount()); }
});

test("empty allowlist is staged without enabling access; deleting its final entry disables access", async () => {
  const client = new Client({ ...settings("none"), allowedDomains: [] });
  const view = await mount(client);
  try {
    await press(pill(view, sandbox.modeAllowlist));
    assert.equal(puts(client).length, 0);
    assert.equal(client.settings.mode, "none");
  } finally { await act(async () => view.unmount()); }
  const saved = new Client({ ...settings(), allowedDomains: ["example.org"], domainNotes: { "example.org": "note" } });
  const list = await mount(saved);
  try {
    await press(list.root.findByProps({ "aria-label": `${sandbox.deleteEntry}: example.org` }));
    assert.equal(saved.settings.mode, "none");
    assert.deepEqual(saved.settings.allowedDomains, []);
    assert.deepEqual(saved.settings.domainNotes, {});
  } finally { await act(async () => list.unmount()); }
});

test("the list shows the address as typed while the rule stays the host", async () => {
  const client = new Client({ ...settings(), allowedDomains: ["example.org"],
    domainAddresses: { "example.org": "https://example.org/research" } } as never);
  const view = await mount(client);
  try {
    const text = JSON.stringify(view.toJSON());
    assert.ok(text.includes("https://example.org/research"), `the typed address is not shown: ${text.slice(0, 400)}`);
    // Deleting drops the display address with the rule.
    await press(view.root.findByProps({ "aria-label": `${sandbox.deleteEntry}: example.org` }));
    assert.equal(JSON.stringify(client.settings).includes("example.org/research"), false);
  } finally { await act(async () => view.unmount()); }
});

test("a failed deletion preserves the entry and reports the failure", async () => {
  const client = new Client(settings());
  client.rejectNextPut = "save failed";
  const view = await mount(client);
  try {
    await press(view.root.findByProps({ "aria-label": `${sandbox.deleteEntry}: example.org` }));
    assert.deepEqual(client.settings.allowedDomains, savedDomains);
    assert.ok(JSON.stringify(view.toJSON()).includes("save failed"));
  } finally { await act(async () => view.unmount()); }
});

test("adding a loopback entry through the editor keeps the explicitly typed port (issue #2817)", async () => {
  // WHATWG URL drops scheme-default ports, which used to silently widen
  // `http://127.0.0.1:80` into the portless any-port loopback entry.
  // The editor is a SettingsModal, whose keydown listener wants `document`;
  // the stub records what it registers and is restored afterwards.
  const registrations: Array<[string, EventListener]> = [];
  const shared = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: {
    addEventListener(type: string, handler: EventListener) { registrations.push([type, handler]); },
    removeEventListener(type: string, handler: EventListener) {
      const at = registrations.findIndex(([, added]) => added === handler);
      if (at >= 0) registrations.splice(at, 1);
    },
  } });
  const client = new Client(settings());
  try {
    const view = await mount(client);
    // Each round must store a distinct entry: a repeat would hit the duplicate
    // refusal, leave the editor open, and end the loop early.
    for (const [typed, stored] of [
      ["http://127.0.0.1:8000", "127.0.0.1:8000"],
      ["https://localhost:443", "localhost:443"],
      // Schemeless input hits the same WHATWG default-port drop in the
      // schemeless branch; the typed port must survive there too, or a
      // single-port grant silently widens to the any-port entry.
      ["127.0.0.1:80", "127.0.0.1:80"],
      ["localhost:80", "localhost:80"],
      ["example.org:80", "example.org:80"],
    ] as const) {
      await press(pill(view, sandbox.addEntry));
      await act(async () => {
        view.root.findByProps({ placeholder: sandbox.domainsPlaceholder }).props.onChange({ target: { value: typed } });
        await flush();
      });
      // The save closes the editor, the way it does for a real user.
      await act(async () => {
        await view.root.findByProps({ className: "sandbox-domain-form" }).props.onSubmit({ preventDefault() {} });
        await flush(20);
      });
      const saved = puts(client).at(-1);
      assert.ok(saved?.allowedDomains.includes(stored), `${typed} must store ${stored}, got ${JSON.stringify(saved?.allowedDomains)}`);
    }
    await act(async () => { view.unmount(); });
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: shared });
  }
});
