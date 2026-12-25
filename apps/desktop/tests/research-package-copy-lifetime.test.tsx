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
 * Lifecycle cases the session-switch suite does not cover: returning to the
 * initiating snapshot, unmount during an in-flight status GET, replacing the
 * API client, and retrying after a successful copy whose first refresh failed.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";

import { TEXT, setLanguage } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.researchPackage;
const projects = [{
  id: "p1",
  name: "Inbox",
  createdAt: "2026-12-22T00:00:00.000Z",
  remoteRunnerHostIds: [],
  settingsOverrides: {},
}];

function stubDocument(): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    activeElement: null,
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener: () => undefined,
  };
  return () => { globals.document = previous; };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush(change: () => void): Promise<void> {
  await act(async () => { change(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

const snapshot = (id: string) => ({
  id,
  title: `Snapshot ${id}`,
  projectId: "p1",
  messages: [],
  researchSnapshot: {
    operationId: `snapshot-${id}`,
    packageChecksum: `sum-${id}`,
    role: "imported_snapshot",
    state: "ready",
    sessionIds: [id],
    createdAt: "2026-12-01T00:00:00.000Z",
    continuationAvailable: true,
  },
});

const copying = (id: string) => ({
  id: `operation-${id}`,
  sourceSessionId: id,
  state: "copying" as const,
  createdAt: "2026-12-22T00:00:00.000Z",
});

const ready = (id: string) => ({
  ...copying(id),
  state: "ready" as const,
  entrySessionId: `destination-${id}`,
});

type Operation = ReturnType<typeof copying> | ReturnType<typeof ready>;

function continueButton(view: ReturnType<typeof create>) {
  return view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.continue)[0];
}

function markup(view: ReturnType<typeof create>) {
  return JSON.stringify(view.toJSON());
}

async function mount(context: TestContext, client: unknown) {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restore = stubDocument();
  const opened: string[] = [];
  let refreshes = 0;
  let refreshImpl = async () => { refreshes += 1; };
  const onOpen = (id: string) => { opened.push(id); };
  const onRefresh = async () => { await refreshImpl(); };
  const element = (id: string, nextClient = client) => React.createElement(ResearchPackage, {
    client: nextClient as never,
    detail: snapshot(id) as never,
    onOpen,
    onRefresh,
    projects,
    request: undefined,
  });
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      if (view) await act(async () => { view.unmount(); });
    } finally {
      restore();
      context.mock.timers.reset();
    }
  });
  await flush(() => { view = create(element("A")); });
  return {
    opened,
    get refreshes() { return refreshes; },
    setRefresh(next: () => Promise<void>) { refreshImpl = next; },
    view: () => view,
    show: (id: string, nextClient = client) => flush(() => { view.update(element(id, nextClient)); }),
    replaceClient: (nextClient: unknown) => flush(() => { view.update(element("A", nextClient)); }),
    unmount: () => flush(() => { view.unmount(); view = undefined as never; }),
    tick: (ms: number) => flush(() => { context.mock.timers.tick(ms); }),
    async clickContinue() {
      const button = continueButton(view);
      assert.ok(button, "missing 继续聊天");
      assert.equal(button.props.disabled, false, "继续聊天 is disabled");
      await flush(() => { (button.props.onClick as () => void)(); });
    },
  };
}

test("staying on the initiating snapshot still opens the finished copy once", async (context) => {
  const start = deferred<Operation>();
  const posts: Array<{ requestId: string }> = [];
  const client = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") {
        posts.push(JSON.parse(init.body ?? "{}") as { requestId: string });
        return start.promise;
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    },
  };
  const ui = await mount(context, client);
  await ui.clickContinue();
  assert.equal(posts.length, 1);
  await flush(() => { start.resolve(ready("A")); });
  assert.deepEqual(ui.opened, ["destination-A"]);
  assert.equal(ui.refreshes, 1);
});

test("returning to A after A→B→A does not auto-open the earlier copy", async (context) => {
  const start = deferred<Operation>();
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") return start.promise;
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    },
  };
  const ui = await mount(context, client);
  await ui.clickContinue();
  await ui.show("B");
  await ui.show("A");
  assert.equal(markup(ui.view()).includes(t.readOnlyTitle), true, "A is visible again");
  await flush(() => { start.resolve(ready("A")); });
  assert.equal(ui.refreshes, 1, "the background copy still refreshes the session list");
  assert.deepEqual(ui.opened, [], "the initiating view token is gone after leaving and returning");
  assert.equal(continueButton(ui.view())?.props.disabled, false, "A can start a new continue after the late result");
});

test("an in-flight status GET that returns after unmount neither opens nor polls again", async (context) => {
  const poll = deferred<Operation>();
  const polls: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") return copying("A");
      if ((init?.method ?? "GET") === "GET" && path === "/api/sessions/A/research-continuations/operation-A") {
        polls.push(path);
        return poll.promise;
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    },
  };
  const ui = await mount(context, client);
  await ui.clickContinue();
  assert.equal(markup(ui.view()).includes(t.copying), true);
  await ui.tick(1000);
  assert.deepEqual(polls, ["/api/sessions/A/research-continuations/operation-A"]);
  await ui.unmount();
  await flush(() => { poll.resolve(copying("A")); });
  await ui.tick(5000);
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.refreshes, 0);
  assert.deepEqual(polls, ["/api/sessions/A/research-continuations/operation-A"], "unmount must not start another status GET");
});

test("replacing the client discards the previous client's late copy result", async (context) => {
  const firstPoll = deferred<Operation>();
  const firstPolls: string[] = [];
  const secondPosts: string[] = [];
  const first = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") return copying("A");
      if ((init?.method ?? "GET") === "GET" && path === "/api/sessions/A/research-continuations/operation-A") {
        firstPolls.push(path);
        return firstPoll.promise;
      }
      throw new Error(`unexpected first ${init?.method ?? "GET"} ${path}`);
    },
  };
  const secondStart = deferred<Operation>();
  const second = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") {
        secondPosts.push(path);
        return secondStart.promise;
      }
      throw new Error(`unexpected second ${init?.method ?? "GET"} ${path}`);
    },
  };
  const ui = await mount(context, first);
  await ui.clickContinue();
  await ui.tick(1000);
  assert.equal(firstPolls.length, 1);
  await ui.replaceClient(second);
  assert.equal(markup(ui.view()).includes(t.copying), false, "the new client starts without the old copying line");
  await ui.clickContinue();
  assert.deepEqual(secondPosts, ["/api/sessions/A/research-continuations"]);
  await flush(() => { firstPoll.resolve(ready("A")); });
  await ui.tick(5000);
  assert.deepEqual(ui.opened, [], "the old client's ready copy must not navigate");
  assert.equal(ui.refreshes, 0);
  assert.equal(firstPolls.length, 1, "the old client must not keep polling");
  await flush(() => { secondStart.resolve(ready("A")); });
  assert.deepEqual(ui.opened, ["destination-A"], "the replacement client still opens its own copy");
});

test("a successful copy whose first refresh failed retries with the same requestId", async (context) => {
  const posts: Array<{ requestId: string }> = [];
  let refreshCalls = 0;
  const client = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST" && path === "/api/sessions/A/research-continuations") {
        posts.push(JSON.parse(init.body ?? "{}") as { requestId: string });
        return ready("A");
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    },
  };
  const ui = await mount(context, client);
  ui.setRefresh(async () => {
    refreshCalls += 1;
    if (refreshCalls === 1) throw new Error("refresh-failed");
  });
  await ui.clickContinue();
  assert.equal(posts.length, 1);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(ui.opened, [], "navigation waits for a successful refresh");
  assert.equal(markup(ui.view()).includes("refresh-failed"), true);
  await ui.clickContinue();
  assert.equal(posts.length, 2);
  assert.equal(typeof posts[0]!.requestId, "string", "the first requestId is a string");
  assert.ok(posts[0]!.requestId.length > 0, "the first requestId is non-empty");
  assert.equal(posts[1]!.requestId, posts[0]!.requestId, "retry the same durable copy");
  assert.equal(refreshCalls, 2);
  assert.deepEqual(ui.opened, ["destination-A"]);
});
