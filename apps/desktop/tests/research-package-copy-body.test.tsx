// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Keep the real client and JSON reader. Only the transport is synthetic.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { ApiClient } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const route = "/api/sessions/A/research-continuations";
const createdAt = "2026-01-01T00:00:00.000Z";
const operation = { sourceSessionId: "A", id: "op-A", createdAt };

async function flush(fn: () => void) {
  await act(async () => { fn(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

async function mount(context: TestContext, stall: "POST" | "GET") {
  const globals = globalThis as { document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  const oldDoc = Object.getOwnPropertyDescriptor(globals, "document");
  const oldAct = Object.getOwnPropertyDescriptor(globals, "IS_REACT_ACT_ENVIRONMENT");
  const oldFetch = globalThis.fetch;
  const posts: string[] = [], opened: string[] = [], auth: string[] = [], unexpected: string[] = [];
  const waiting: Array<{ response: Response; signal?: AbortSignal | null }> = [];
  let aborted = 0, refreshes = 0;
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      if (view) await flush(() => view.unmount());
      assert.deepEqual(unexpected, []);
    } finally {
      globalThis.fetch = oldFetch;
      context.mock.timers.reset();
      if (oldDoc) Object.defineProperty(globals, "document", oldDoc);
      else delete globals.document;
      if (oldAct) Object.defineProperty(globals, "IS_REACT_ACT_ENVIRONMENT", oldAct);
      else delete globals.IS_REACT_ACT_ENVIRONMENT;
    }
  });
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.document = { activeElement: null, addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [] };
  context.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    auth.push(new Headers(init?.headers).get("authorization") ?? "");
    if (method === "POST" && String(input) === route) {
      posts.push(JSON.parse(String(init?.body)).requestId);
      if (posts.length > 1) return Response.json({ ...operation, state: "ready", entrySessionId: "copy-A" }, { status: 202 });
      if (stall === "GET") return Response.json({ ...operation, state: "copying" }, { status: 202 });
    } else if (stall !== "GET" || method !== "GET" || String(input) !== route + "/op-A") {
      unexpected.push(method + " " + String(input));
      throw new Error("Unscripted fetch");
    }
    // Headers and part of the JSON arrive. Only the signal received by fetch
    // can interrupt response.json(), even if the component stops awaiting it.
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"state":'));
      const abort = () => { aborted++; controller.error(signal?.reason); };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    } });
    const response = new Response(body, { status: method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } });
    waiting.push({ response, signal });
    return response;
  };
  const element = (client: ApiClient) => <ResearchPackage client={client} projects={[]} request={undefined}
    detail={{ id: "A", title: "A", projectId: "p1", messages: [], researchSnapshot: {
      operationId: "snapshot-A", packageChecksum: "sum-A", role: "imported_snapshot",
      state: "ready", sessionIds: ["A"], createdAt, continuationAvailable: true,
    } } as never}
    onOpen={id => { opened.push(id); }} onRefresh={async () => { refreshes++; }} />;
  const click = async () => {
    const button = view.root.findAll(n => n.type === "button" && n.props.children === TEXT.researchPackage.continue)[0];
    assert.ok(button && !button.props.disabled, "continue is unavailable");
    await flush(() => { (button.props.onClick as () => void)(); });
  };
  const tick = (ms: number) => flush(() => context.mock.timers.tick(ms));
  const reading = (n: number) => {
    assert.equal(waiting.length, n);
    const { response, signal } = waiting[n - 1]!;
    assert.ok(response.bodyUsed, "headers arrived but ApiClient has not started consuming the body");
    assert.ok(signal && !signal.aborted, "missing or already-aborted transport signal");
    assert.equal(auth.at(-1), "Bearer synthetic-first");
  };
  await flush(() => { view = create(element(new ApiClient("synthetic-first"))); });
  await click();
  if (stall === "GET") await tick(1000);
  reading(1);
  assert.ok(posts[0]);
  return { click, tick, reading, posts, auth, opened, waiting,
    get aborted() { return aborted; }, get refreshes() { return refreshes; },
    replace: () => flush(() => view.update(element(new ApiClient("synthetic-second")))),
  };
}

for (const method of ["POST", "GET"] as const) {
  test(`${method} abort reaches a partial JSON body and manual retry reuses the request id`, async context => {
    const ui = await mount(context, method);
    const attempts = method === "POST" ? 1 : 5;
    for (let n = 1; n <= attempts; n++) {
      if (n > 1) { await ui.tick(3000); ui.reading(n); }
      await ui.tick(60_000);
      assert.equal(ui.aborted, n);
      assert.equal(ui.waiting[n - 1]!.signal?.aborted, true);
    }
    assert.equal(ui.posts.length, 1);
    assert.equal(ui.refreshes, 0);
    assert.deepEqual(ui.opened, []);
    await ui.click();
    await ui.tick(60_000);
    assert.deepEqual(ui.posts, [ui.posts[0], ui.posts[0]]);
    assert.equal(ui.waiting.length, attempts);
    assert.equal(ui.refreshes, 1);
    assert.deepEqual(ui.opened, ["copy-A"]);
  });

  test(`client replacement cancels the old ${method} body without refreshing or navigating`, async context => {
    const ui = await mount(context, method);
    await ui.replace();
    assert.equal(ui.aborted, 1, "the old body must be cancelled before its deadline");
    await ui.tick(60_000);
    assert.equal(ui.refreshes, 0);
    assert.deepEqual(ui.opened, []);
    assert.equal(ui.waiting.length, 1);
    await ui.click();
    await ui.tick(60_000);
    assert.equal(ui.auth.at(-1), "Bearer synthetic-second");
    assert.equal(ui.posts.length, 2);
    assert.notEqual(ui.posts[0], ui.posts[1]);
    assert.equal(ui.waiting.length, 1);
    assert.equal(ui.refreshes, 1);
    assert.deepEqual(ui.opened, ["copy-A"]);
  });
}
