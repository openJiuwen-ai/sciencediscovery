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

/** Interleaved copy requests on one mounted component, with no real transport. */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";

import { TEXT, setLanguage } from "../src/text.js";
import { ResearchPackage, type PackageRequest } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const projects = [{
  id: "p1",
  name: "Inbox",
  createdAt: "2026-12-22T00:00:00.000Z",
  remoteRunnerHostIds: [],
  settingsOverrides: {},
}];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type Owner = "A" | "B";
const session = (id: Owner) => "/api/sessions/" + id;
const startPath = (id: Owner) => session(id) + "/research-continuations";
const statusPath = (id: Owner) => startPath(id) + "/operation-" + id;
const branchRequest = (id: Owner): PackageRequest => ({
  kind: "branch", projectId: "p1", sessionId: id, messageId: "message-" + id,
});
const live = (id: Owner) => ({ id, title: id, projectId: "p1", messages: [{ id: "message-" + id }] });
const snapshot = (id: Owner) => ({
  ...live(id), messages: [],
  researchSnapshot: {
    operationId: "snapshot-" + id, packageChecksum: "sum-" + id, role: "imported_snapshot",
    state: "ready", sessionIds: [id], createdAt: "2026-12-01T00:00:00.000Z", continuationAvailable: true,
  },
});
const copying = (id: Owner) => ({
  id: "operation-" + id, sourceSessionId: id, state: "copying" as const, createdAt: "2026-12-22T00:00:00.000Z",
});
const ready = (id: Owner) => ({ ...copying(id), state: "ready" as const, entrySessionId: "destination-" + id });
type Operation = (ReturnType<typeof copying> | ReturnType<typeof ready>) & { sourceMessageId?: string };

async function flush(change: () => void): Promise<void> {
  await act(async () => { change(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

async function mount(context: TestContext, initialBranch?: PackageRequest) {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restore = stubDocument();
  const opened: string[] = [];
  const posts: Array<{
    path: string;
    body: { requestId: string; messageId?: string };
    reply: ReturnType<typeof deferred<Operation>>;
  }> = [];
  const polls: string[] = [];
  const completed = { A: deferred<Operation>(), B: deferred<Operation>() };
  const unexpected: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        const reply = deferred<Operation>();
        posts.push({ path, body: JSON.parse(init?.body ?? "{}"), reply });
        return reply.promise;
      }
      for (const id of ["A", "B"] as const) {
        if (method === "GET" && path === session(id)) return live(id);
        if (method === "GET" && path === statusPath(id)) {
          polls.push(path);
          return completed[id].promise;
        }
      }
      unexpected.push(method + " " + path);
      throw new Error("Unexpected request in offline test");
    },
  } as never;
  const onOpen = (id: string) => { opened.push(id); };
  let refreshes = 0;
  const onRefresh = async () => { refreshes += 1; };
  const element = (id: Owner, request?: PackageRequest) => React.createElement(ResearchPackage, {
    client, detail: (initialBranch ? live(id) : snapshot(id)) as never,
    onOpen, onRefresh, projects, request,
  });
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      if (view) await act(async () => { view.unmount(); });
      assert.deepEqual(unexpected, []);
    } finally {
      restore();
      context.mock.timers.reset();
    }
  });
  await flush(() => { view = create(element("A", initialBranch)); });
  const reopenBranch = (id: Owner) => flush(() => view.update(element(id, branchRequest(id))));
  const showB = (request = initialBranch) => flush(() => view.update(element("B", request)));
  const button = (label: string) =>
    view.root.findAll(node => node.type === "button" && String(node.props.children) === label)[0];
  async function click(label: string) {
    const current = button(label);
    assert.ok(current, "missing button " + label);
    assert.equal(current.props.disabled, false, "disabled button " + label);
    await flush(() => { (current.props.onClick as () => void)(); });
  }
  async function start(id: Owner) {
    const index = posts.length;
    await click(TEXT.researchPackage.continue);
    assert.equal(posts.length, index + 1, "one POST for " + id);
    const post = posts[index]!;
    assert.equal(post.path, startPath(id));
    assert.equal(typeof post.body.requestId, "string");
    assert.ok(post.body.requestId.length > 0);
    assert.equal(post.body.messageId, undefined);
    return post;
  }
  const tick = (ms: number) => flush(() => { context.mock.timers.tick(ms); });
  const markup = () => JSON.stringify(view.toJSON());
  return { opened, posts, polls, completed, showB, button, click, start, tick, markup, reopenBranch, refreshes: () => refreshes };
}

test("a late copying acknowledgement for A cannot replace B's pending status GET", async (context) => {
  const ui = await mount(context);
  const a = await ui.start("A");
  await ui.showB();
  const b = await ui.start("B");
  await flush(() => b.reply.resolve(copying("B")));
  await ui.tick(1000);
  assert.deepEqual(ui.polls, [statusPath("B")]);

  await flush(() => a.reply.resolve(copying("A")));
  await ui.tick(1000);
  assert.deepEqual(ui.opened, []);
  await flush(() => ui.completed.B.resolve(ready("B")));
  assert.deepEqual(ui.opened, ["destination-B"], "B must finish while A is still pending");

  // A may be polled in the background or its late acknowledgement discarded.
  // Deliver its terminal result after B and drain any delayed poll.
  await flush(() => ui.completed.A.resolve(ready("A")));
  await ui.tick(5000);
  assert.deepEqual(ui.opened, ["destination-B"]);
  assert.deepEqual(ui.posts.map(p => p.path), [startPath("A"), startPath("B")]);
  assert.equal(ui.polls.filter(path => path === statusPath("B")).length, 1);
  assert.ok(ui.polls.filter(path => path === statusPath("A")).length <= 1);
});

test("completion of A between a lost B POST response and retry preserves B's requestId", async (context) => {
  const ui = await mount(context);
  const a = await ui.start("A");
  await ui.showB();
  const b = await ui.start("B");
  await flush(() => b.reply.reject(new TypeError("B-response-lost")));
  assert.ok(ui.markup().includes("B-response-lost"));
  await flush(() => a.reply.resolve(ready("A")));
  assert.deepEqual(ui.opened, []);
  const retry = await ui.start("B");
  assert.equal(retry.body.requestId, b.body.requestId, "retry the same uncertain submission");
  await flush(() => retry.reply.resolve(ready("B")));
  assert.deepEqual(ui.posts.map(p => p.path), [startPath("A"), startPath("B"), startPath("B")]);
  assert.deepEqual(ui.opened, ["destination-B"]);
  assert.equal(ui.markup().includes("B-response-lost"), false);
});

test("an unconfirmed branch dialog from A cannot submit after switching to B", async (context) => {
  const ui = await mount(context, branchRequest("A"));
  const label = TEXT.researchPackage.branch;
  assert.equal(ui.button(label)?.props.disabled, false, "A was ready to confirm");
  assert.equal(ui.posts.length, 0);
  // Preserve the original request object while App swaps the active detail.
  await ui.showB();
  const stale = ui.button(label);
  if (stale && !stale.props.disabled) await ui.click(label);
  assert.deepEqual(ui.posts.map(p => p.path), [], "stale confirmation cannot submit for either session");
  assert.deepEqual(ui.opened, []);

  await ui.showB(branchRequest("B"));
  await ui.click(label);
  assert.deepEqual(ui.posts.map(p => p.path), [session("B") + "/conversation-branches"]);
  const post = ui.posts[0]!;
  assert.equal(post.body.messageId, "message-B");
  assert.ok(post.body.requestId);
  await flush(() => post.reply.resolve({ ...ready("B"), sourceMessageId: "message-B" }));
  assert.deepEqual(ui.opened, ["destination-B"]);
});

async function checkBranchMessage(context: TestContext, via: "POST" | "GET", problem: "missing" | "wrong") {
  const ui = await mount(context, branchRequest("A"));
  const label = TEXT.researchPackage.branch;
  const sourceMessageId = "message-A";
  const path = session("A") + "/conversation-branches";
  const valid = { ...ready("A"), sourceMessageId };
  // The operation, source session and destination all match. Only the selected
  // reply is absent or different. In particular, a bad GET has the right job ID.
  const invalid = problem === "missing" ? ready("A") : { ...ready("A"), sourceMessageId: "other-message" };

  await ui.click(label);
  assert.deepEqual(ui.posts.map(p => p.path), [path]);
  const first = ui.posts[0]!;
  assert.equal(first.body.messageId, sourceMessageId);
  assert.ok(first.body.requestId);
  if (via === "GET") {
    await flush(() => first.reply.resolve({ ...copying("A"), sourceMessageId }));
    await ui.tick(1000);
    assert.deepEqual(ui.polls, [statusPath("A")]);
    await flush(() => ui.completed.A.resolve(invalid));
  } else {
    await flush(() => first.reply.resolve(invalid));
  }
  assert.deepEqual(ui.opened, [], "unverified branch must not open");
  assert.equal(ui.refreshes(), 0);
  assert.ok(ui.markup().includes(TEXT.researchPackage.failed), "the invalid reply reached the error state");

  if (via === "GET") {
    assert.equal(ui.button(label), undefined, "the copying acknowledgement closed the dialog");
    ui.completed.A = deferred<Operation>();
    await ui.reopenBranch("A"); // New request prop on the original component.
  }
  await ui.click(label);
  assert.deepEqual(ui.posts.map(p => p.path), [path, path]);
  const retry = ui.posts[1]!;
  assert.deepEqual(retry.body, first.body, "retry the same message and requestId");
  if (via === "GET") {
    await flush(() => retry.reply.resolve({ ...copying("A"), sourceMessageId }));
    await ui.tick(1000);
    assert.deepEqual(ui.polls, [statusPath("A"), statusPath("A")]);
    await flush(() => ui.completed.A.resolve(valid));
  } else {
    await flush(() => retry.reply.resolve(valid));
    assert.deepEqual(ui.polls, []);
  }
  assert.deepEqual(ui.opened, ["destination-A"], "the matching response must still open once");
  assert.equal(ui.refreshes(), 1);
  assert.equal(ui.markup().includes(TEXT.researchPackage.failed), false);
}

test("branch POST rejects missing sourceMessageId and keeps requestId", context => checkBranchMessage(context, "POST", "missing"));
test("branch POST rejects wrong sourceMessageId and keeps requestId", context => checkBranchMessage(context, "POST", "wrong"));
test("branch GET rejects missing sourceMessageId and keeps requestId", context => checkBranchMessage(context, "GET", "missing"));
test("branch GET rejects wrong sourceMessageId and keeps requestId", context => checkBranchMessage(context, "GET", "wrong"));
