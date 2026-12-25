// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Only synthetic sessionStorage and controlled responses. No shell or network.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const owner = "8cddfbe6-55d7-48e4-8008-f54540ed90c9";
const scope = "a".repeat(64);
const identity = { owner, scope, generation: 1 };
const key = "sd.snapshot-copy.retry.v1:" + owner + ":" + scope;
const other = "f044af14-a0d0-4b9e-a186-47d0702c327a";
const ready = { sourceSessionId: "source", state: "ready", id: "op", entrySessionId: "destination",
  createdAt: "2026-01-01T00:00:00.000Z" };

async function mount(context: TestContext, initial = identity, fault = "") {
  const data = new Map<string, string>();
  const posts: string[] = [], opened: string[] = [], unexpected: string[] = [];
  let accesses = 0;
  const storage = {
    get length() {
      if (fault === "scan") throw new Error("enumeration blocked");
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (k: string) => {
      if (fault === "read") throw new Error("read refused");
      return data.get(k) ?? null;
    },
    setItem: (k: string, value: string) => {
      if (fault === "write") throw new Error("quota");
      if (fault === "full" && !data.has(k) && data.size >= 3) throw new DOMException("full", "QuotaExceededError");
      data.set(k, value);
    },
    removeItem: (k: string) => { data.delete(k); },
  };
  const events = { addEventListener() {}, removeEventListener() {} };
  const stubs = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: { ...events, activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
    window: { ...events, setTimeout, clearTimeout, get sessionStorage() {
      accesses++;
      if (fault === "denied") throw new Error("storage disabled");
      return storage;
    } },
  };
  const old = Object.keys(stubs).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      await act(async () => view?.unmount());
      assert.deepEqual(unexpected, []);
    } finally {
      for (const [k, descriptor] of old) {
        if (descriptor) Object.defineProperty(globalThis, k, descriptor);
        else Reflect.deleteProperty(globalThis, k);
      }
    }
  });
  for (const [k, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
  }
  const replies: Array<() => unknown> = [];
  const client = {
    async request(path: string, init?: RequestInit) {
      if (init?.method !== "POST" || path !== "/api/sessions/source/research-continuations") {
        unexpected.push(path);
        throw new Error("unexpected request");
      }
      posts.push(JSON.parse(String(init.body)).requestId);
      const reply = replies.shift();
      if (!reply) throw new Error("synthetic lost acknowledgement");
      return reply();
    },
  };
  function panel(props = initial, api = client) {
    return <ResearchPackage client={api as never} projects={[]}
      copyOwner={props.owner || undefined} copyGeneration={props.generation}
      detail={{ id: "source", projectId: "p", title: "source", messages: [],
        copyRetryScope: props.scope || undefined, researchSnapshot: {
          role: "imported_snapshot", state: "ready", continuationAvailable: true,
          operationId: "import", packageChecksum: "sample", sessionIds: ["source"], createdAt: ready.createdAt,
        } } as never}
      onOpen={id => opened.push(id)} onRefresh={async () => {}} />;
  }
  const button = () => view.root.findAll(node =>
    node.type === "button" && node.props.children === TEXT.researchPackage.continue)[0]!;
  const click = async () => {
    const action = button();
    assert.equal(action.props.disabled, false);
    await act(async () => { (action.props.onClick as () => void)(); });
  };
  const reload = async () => {
    if (view) await act(async () => view.unmount());
    await act(async () => { view = create(panel()); });
  };
  await reload();
  return { data, posts, opened, replies, click, reload, button, accesses: () => accesses,
    swap: (props: typeof identity, changeClient = false) =>
      act(async () => { view.update(panel(props, changeClient ? { ...client } : client)); }) };
}

test("store only the id and expiry, reject foreign replays and retire a verified failed operation", async context => {
  const ui = await mount(context);
  const before = Date.now();
  await ui.click();
  assert.deepEqual([...ui.data.keys()], [key]);
  const saved = JSON.parse(ui.data.get(key)!);
  assert.deepEqual(Object.keys(saved).sort(), ["expiresAt", "requestId"]);
  assert.equal(saved.requestId, ui.posts[0]);
  assert.ok(saved.expiresAt >= before + 1_800_000 && saved.expiresAt <= Date.now() + 1_800_000);
  for (const wrong of [{ sourceSessionId: "foreign" }, { sourceMessageId: "message" }, { requestId: other }]) {
    await ui.reload();
    const count = ui.posts.length;
    ui.replies.push(() => ({ ...ready, ...wrong }));
    await ui.click();
    assert.equal(ui.posts.length, count + 1);
    assert.equal(ui.posts.at(-1), saved.requestId);
    assert.deepEqual(ui.opened, []);
    assert.equal(JSON.parse(ui.data.get(key)!).requestId, saved.requestId);
  }
  ui.replies.push(() => ({ ...ready, state: "failed", requestId: saved.requestId }));
  await ui.click();
  assert.equal(ui.data.size, 0);
  await ui.reload();
  await ui.click();
  assert.notEqual(ui.posts.at(-1), saved.requestId);
});

for (const change of ["owner", "scope", "client", "generation"] as const) {
  test("identity change isolates a pending response: " + change, async context => {
    const initial = change === "generation" ? { ...identity, owner: "" } : identity;
    const ui = await mount(context, initial);
    let release!: () => void;
    const pending = new Promise<void>(done => { release = done; });
    ui.replies.push(async () => { await pending; return ready; });
    const oldClick = ui.button().props.onClick as () => void;
    await ui.click();
    assert.equal(ui.button().props.disabled, true);
    const next = change === "owner" ? { ...initial, owner: other }
      : change === "scope" ? { ...initial, scope: "b".repeat(64) }
      : change === "generation" ? { ...initial, generation: 2 } : initial;
    await ui.swap(next, change === "client");
    await act(async () => { oldClick(); });
    assert.equal(ui.posts.length, 1, "old client callback submitted");
    await ui.click();
    assert.equal(ui.posts.length, 2);
    // Replacing only the transport leaves the same authenticated tab identity.
    assert.equal(ui.posts[0] === ui.posts[1], change === "client");
    const current = [...ui.data];
    await act(async () => { release(); await pending; });
    assert.deepEqual(ui.opened, []);
    assert.deepEqual([...ui.data], current);
    await ui.click();
    assert.equal(ui.posts[2], ui.posts[1]);
  });
}

for (const fault of ["owner", "scope", "no-owner", "no-scope", "denied", "read", "write"] as const) {
  test("a missing identity or unavailable storage keeps in-memory retry only: " + fault, async context => {
    const ui = await mount(context, {
      ...identity, owner: fault === "owner" ? "bad" : fault === "no-owner" ? "" : owner,
      scope: fault === "scope" ? scope.toUpperCase() : fault === "no-scope" ? "" : scope,
    }, fault);
    await ui.click();
    await ui.click();
    assert.equal(ui.posts.length, 2);
    assert.equal(ui.posts[0], ui.posts[1]);
    assert.equal(ui.data.size, 0);
    if (fault.includes("owner") || fault.includes("scope")) assert.equal(ui.accesses(), 0);
    else assert.ok(ui.accesses() > 0);
    await ui.reload();
    await ui.click();
    assert.notEqual(ui.posts[2], ui.posts[0]);
  });
}

test("expired or malformed identities cannot supply the next request id", async context => {
  const ui = await mount(context);
  const expiresAt = Date.now() + 60_000;
  for (const value of ["{", JSON.stringify({ requestId: other, expiresAt: Date.now() - 1 }),
    JSON.stringify({ requestId: "not-a-uuid", expiresAt }), JSON.stringify({ requestId: other, expiresAt, extra: 1 })]) {
    ui.data.set(key, value);
    await ui.reload();
    await ui.click();
    assert.notEqual(ui.posts.at(-1), other);
    assert.notEqual(ui.posts.at(-1), "not-a-uuid");
    assert.equal(JSON.parse(ui.data.get(key)!).requestId, ui.posts.at(-1));
  }
});

test("a late terminal response cannot clear a newer identity in the same slot", async context => {
  const ui = await mount(context);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  ui.replies.push(async () => { await held; return { ...ready, state: "failed" }; });
  await ui.click();
  const current = JSON.stringify({ requestId: other, expiresAt: Date.now() + 60_000 });
  ui.data.set(key, current);
  await act(async () => { release(); await held; });
  assert.equal(ui.data.get(key), current);
  await ui.reload();
  await ui.click();
  assert.equal(ui.posts[1], other);
});

test("full tab reclaims an expired retry before saving a new request across reload", async context => {
  const ui = await mount(context, identity, "full");
  const expiredKey = key.replace(scope, "b".repeat(64));
  const liveKey = key.replace(scope, "c".repeat(64));
  const live = JSON.stringify({ requestId: other, expiresAt: Date.now() + 60_000 });
  ui.data.set("draft", "keep");
  ui.data.set(liveKey, live);
  ui.data.set(expiredKey, JSON.stringify({ requestId: other, expiresAt: Date.now() - 1 }));
  await ui.click();
  await ui.reload();
  assert.equal(ui.posts.length, 1);
  await ui.click();
  assert.equal(ui.posts.length, 2);
  assert.equal(ui.posts[1], ui.posts[0]);
  assert.equal(ui.data.has(expiredKey), false);
  assert.equal(ui.data.get(liveKey), live);
  assert.equal(ui.data.get("draft"), "keep");
  assert.deepEqual(ui.opened, []);
});

test("blocked enumeration does not prevent saving a retry across reload", async context => {
  const ui = await mount(context, identity, "scan");
  await ui.click();
  await ui.reload();
  await ui.click();
  assert.equal(ui.posts.length, 2);
  assert.equal(ui.posts[1], ui.posts[0]);
  assert.deepEqual(ui.opened, []);
});
