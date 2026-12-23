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

/** Synthetic copy status failures in the mounted desktop view. Run beside
 *  research-package-copy-lifetime.test.tsx. No live server or client settings.
 *  Count POSTs separately from durable operations keyed by requestId. */
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { ApiRequestError } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const start = "/api/sessions/A/research-continuations";
const busy = () => new ApiRequestError("Synthetic EBUSY", 503, "EBUSY");
const t = TEXT.researchPackage;
type Status = "busy" | "copying" | "ready";

const projects = [{
  id: "p1",
  name: "Inbox",
  createdAt: "2026-12-22T00:00:00.000Z",
  remoteRunnerHostIds: [],
  settingsOverrides: {},
}];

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

async function mount(context: TestContext, starts: Status[], reads: Status[]) {
  const globals = globalThis as { document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  const oldDocument = Object.getOwnPropertyDescriptor(globals, "document");
  const oldAct = Object.getOwnPropertyDescriptor(globals, "IS_REACT_ACT_ENVIRONMENT");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.document = {
    activeElement: null, addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
  };
  const posts: string[] = [], gets: string[] = [], opened: string[] = [], unexpected: string[] = [];
  const ids = new Map<string, string>();
  let refreshes = 0;
  function reply(plan: Status[], id: string) {
    const state = plan.shift();
    if (state === "busy") throw busy();
    if (!state) {
      unexpected.push("out of scripted responses");
      throw new Error("Unexpected request");
    }
    return { state, id, sourceSessionId: "A", createdAt: "2026-01-01T00:00:00.000Z",
      ...(state === "ready" ? { entrySessionId: "copy-" + id } : {}) };
  }
  const client = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && path === start) {
        const { requestId } = JSON.parse(String(init?.body)) as { requestId: string };
        posts.push(requestId);
        // Model a committed operation whose reply can still fail.
        if (!ids.has(requestId)) ids.set(requestId, "op-" + (ids.size + 1));
        return reply(starts, ids.get(requestId)!);
      }
      if (method === "GET" && path === start + "/op-1") {
        gets.push(path);
        return reply(reads, "op-1");
      }
      unexpected.push(method + " " + path);
      throw new Error("Unexpected transport call");
    },
  };
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      if (view) await act(async () => { view.unmount(); });
      assert.deepEqual(unexpected, []);
    } finally {
      context.mock.timers.reset();
      if (oldDocument) Object.defineProperty(globals, "document", oldDocument);
      else delete globals.document;
      if (oldAct) Object.defineProperty(globals, "IS_REACT_ACT_ENVIRONMENT", oldAct);
      else delete globals.IS_REACT_ACT_ENVIRONMENT;
    }
  });
  await flush(() => {
    view = create(<ResearchPackage client={client as never} projects={projects} request={undefined}
      detail={snapshot("A") as never} onOpen={(id) => { opened.push(id); }}
      onRefresh={async () => { refreshes++; }} />);
  });
  function button() {
    const control = view.root.findAll(node =>
      node.type === "button" && String(node.props.children) === t.continue)[0];
    assert.ok(control);
    return control;
  }
  const tick = (ms: number) => flush(() => context.mock.timers.tick(ms));
  const alert = () => view.root.findAll(node => node.props.role === "alert").map(node => String(node.props.children));
  function expectPending(value: boolean) {
    assert.equal(button().props.disabled, value);
    assert.equal(view.root.findAll(node => node.props.role === "status" &&
      String(node.props.children) === t.copying).length, value ? 1 : 0);
  }
  async function click() {
    const control = button();
    assert.equal(control.props.disabled, false);
    await flush(() => { (control.props.onClick as () => void)(); });
    assert.equal(typeof posts[0], "string");
    assert.ok(posts[0]!.length);
    assert.equal(ids.size, 1, "same-request retries must identify only one copy");
  }
  async function pollAfter(ms: number) {
    const before = gets.length;
    await tick(ms - 1);
    assert.equal(gets.length, before, "unexpected early status request");
    await tick(1);
    assert.equal(gets.length, before + 1, "expected a single status request");
  }
  async function verifyDone(expectedGets: number) {
    expectPending(false);
    assert.deepEqual(alert(), []);
    await tick(60_000);
    assert.deepEqual(posts, [posts[0], posts[0]]);
    assert.equal(ids.size, 1);
    assert.equal(gets.length, expectedGets);
    assert.deepEqual([starts, reads, unexpected], [[], [], []]);
    assert.equal(refreshes, 1);
    assert.deepEqual(opened, ["copy-op-1"]);
  }
  return { click, tick, pollAfter, alert, expectPending, verifyDone, posts, gets, opened };
}

test("a rejected copy POST retries the same request and a successful status read resets the failure budget", async context => {
  const ui = await mount(context, ["busy", "copying"], ["busy", "busy", "busy", "busy", "copying", "busy", "ready"]);
  await ui.click();
  assert.deepEqual(ui.alert(), ["Synthetic EBUSY"]);
  ui.expectPending(false);
  await ui.tick(60_000);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.gets.length, 0);
  await ui.click();
  assert.deepEqual(ui.posts, [ui.posts[0], ui.posts[0]]);
  // Four failures, a valid "copying", another failure. The sixth read
  // must use the normal 1s interval and must not count as a fifth failure.
  for (const ms of [1000, 3000, 3000, 3000, 3000, 1000]) {
    await ui.pollAfter(ms);
    ui.expectPending(true);
    assert.deepEqual(ui.alert(), []);
    assert.equal(ui.posts.length, 2);
    assert.deepEqual(ui.opened, []);
  }
  await ui.pollAfter(3000);
  await ui.verifyDone(7);
});

test("five failed status reads unlock manual retry with the original request and no duplicate copy", async context => {
  const ui = await mount(context, ["copying", "ready"], ["busy", "busy", "busy", "busy", "busy"]);
  await ui.click();
  for (const ms of [1000, 3000, 3000, 3000]) {
    await ui.pollAfter(ms);
    ui.expectPending(true);
    assert.deepEqual(ui.alert(), []);
  }
  await ui.pollAfter(3000);
  ui.expectPending(false);
  assert.deepEqual(ui.alert(), [t.copyPollingFailed]);
  await ui.tick(60_000);
  assert.equal(ui.gets.length, 5);
  assert.equal(ui.posts.length, 1);
  assert.deepEqual(ui.opened, []);
  await ui.click();
  await ui.verifyDone(5);
});
