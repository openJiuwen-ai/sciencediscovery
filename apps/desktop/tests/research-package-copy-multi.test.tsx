// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Two unverified copies in one workspace must keep separate receipts. Opening,
 * confirming, failing or leaving one destination cannot clear the other, and
 * each row unlocks only after its own current GET matches.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const sourceA = "snapshot-A";
const sourceB = "snapshot-B";
const first = "copy-1";
const second = "copy-2";
const away = "away";
const timestamp = "2026-01-01T00:00:00.000Z";
const tick = () => new Promise<void>((done) => setTimeout(done, 0));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}

function browserStubs() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  const events = { addEventListener() {}, removeEventListener() {} };
  const values = {
    IS_REACT_ACT_ENVIRONMENT: true,
    localStorage,
    window: { ...events, localStorage, setTimeout, clearTimeout, setInterval, clearInterval },
    document: {
      ...events, visibilityState: "hidden", documentElement: {}, activeElement: null,
      querySelector: () => null, querySelectorAll: () => [],
    },
    fetch: async () => { throw new Error("No network in the multi-copy fixture"); },
  };
  const previous = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return () => {
    for (const key of Object.keys(values)) {
      const old = previous.get(key);
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

async function settle(change: () => void | Promise<void>) {
  await act(async () => { await change(); await tick(); });
}
async function until(condition: () => boolean, label: string) {
  for (let turn = 0; turn < 50 && !condition(); turn++) await act(tick);
  assert.ok(condition(), label);
}

async function mount(context: TestContext, options: {
  replaceA?: boolean;
} = {}) {
  const restore = browserStubs();
  const catalog = workspaceCatalog([sourceA, sourceB, away]);
  const refresh = gate();
  const readsA = gate(), readsA2 = gate(), readsB = gate(), readsB2 = gate();
  let copyReadsA = 0, copyReadsB = 0;
  const posts: string[] = [], reads: string[] = [];
  const operationIds = new Map<string, string>();
  const errors: string[] = [];
  const writes: string[] = [];
  let refreshing = false;
  let renderer!: ReactTestRenderer;
  let handle!: ReturnType<typeof useWorkspace>;
  const rejectAuth = () => { errors.push("unexpected authorization failure"); };
  context.after(async () => {
    try {
      await act(async () => {
        renderer?.unmount();
        refresh.release();
        readsA.release(); readsA2.release(); readsB.release(); readsB2.release();
        await tick();
      });
      assert.deepEqual(errors, []);
    } finally { restore(); }
  });

  let client = {
    fetchStream: async (path: string, init: RequestInit) => {
      writes.push((init.method ?? "GET") + " " + path);
      return new Promise<Response>(() => {});
    },
    token: "",
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && path.includes("/workspace/upload")) {
        writes.push(method + " " + path);
        return { uploaded: [{ originalName: "draft.txt", path: "draft.txt", status: "uploaded" }], errors: [] };
      }
      if ((path === "/api/sessions/" + sourceA + "/research-continuations"
        || path === "/api/sessions/" + sourceB + "/research-continuations") && method === "POST") {
        const requestId = JSON.parse(String(init?.body)).requestId as string;
        if (!requestId) throw new Error("Missing request id");
        posts.push(requestId);
        if (!operationIds.has(requestId)) operationIds.set(requestId, "copy-" + (operationIds.size + 1));
        const destination = operationIds.get(requestId)!;
        catalog.remember(destination).researchSnapshot = {
          role: "research_copy", operationId: "operation-" + destination, state: "ready",
          sessionIds: [destination], packageChecksum: "fixture", createdAt: timestamp,
        };
        return { state: "ready", id: "operation-" + destination, sourceSessionId: path.split("/")[3],
          entrySessionId: destination, createdAt: timestamp };
      }
      if (method === "GET" && path === "/api/projects" && posts.length && !refreshing) {
        refreshing = true;
        await refresh.promise;
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      if (method !== "GET") {
        errors.push(method + " " + path);
        throw new Error("Unexpected write " + path);
      }
      const match = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (match) {
        const id = match[1]!;
        if (!catalog.sessions.has(id)) throw new Error("Unknown fixture session " + id);
        reads.push(id);
        if (id === first && posts.length) {
          copyReadsA += 1;
          await (copyReadsA === 1 ? readsA.promise : readsA2.promise);
        }
        if (id === second && posts.length) {
          copyReadsB += 1;
          await (copyReadsB === 1 ? readsB.promise : readsB2.promise);
        }
        const row = catalog.remember(id);
        if (id === away) return { ...row, messages: [] };
        if (id === sourceA || id === sourceB) {
          return { ...row, messages: [], researchSnapshot: {
            role: "imported_snapshot", operationId: "source-" + id, sessionIds: [id], createdAt: timestamp,
            state: "ready", packageChecksum: "fixture", continuationAvailable: true,
          } };
        }
        const replace = options.replaceA && id === first && copyReadsA >= 2;
        return { ...row, messages: [], researchSnapshot: {
          role: "research_copy",
          operationId: replace ? "another" : "operation-" + id, sessionIds: [id], createdAt: timestamp,
          state: "ready", packageChecksum: "fixture",
        }, ...(replace ? { title: "wrong-destination" } : {}) };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return [];
    },
  } as unknown as ApiClient;

  function Parent() {
    handle = useWorkspace(client, rejectAuth);
    const { state, actions } = handle;
    return <ResearchPackage client={client} request={undefined} projects={state.projects} detail={state.detail}
      onOpen={(id, owner) => { void actions.openSession(id, undefined, owner); }}
      onRefresh={actions.refreshSessions} />;
  }
  function button() {
    return renderer.root.findAll((node: ReactTestInstance) =>
      node.type === "button" && String(node.props.children) === TEXT.researchPackage.continue)[0];
  }
  const select = (id: string) => settle(() => handle.actions.openSession(id, "p"));
  const tap = (id: string) => settle(() => { void handle.actions.openSession(id, "p"); });
  await settle(() => { renderer = create(<Parent />); });
  await select(sourceA);
  await until(() => handle.state.detail?.id === sourceA && !!button(), "snapshot A not mounted");

  async function start() {
    const control = button();
    assert.ok(control && !control.props.disabled, "continue must be enabled on the current snapshot");
    await settle(() => { (control.props.onClick as () => void)(); });
  }
  async function openCopyA() {
    await start();
    await until(() => refreshing, "copy A did not enter workspace refresh");
    await settle(refresh.release);
    await until(() => reads.includes(first) && handle.state.sessionId === first, "copy A GET did not start");
  }
  async function openCopyB() {
    await select(sourceB);
    await until(() => handle.state.detail?.id === sourceB && !!button(), "snapshot B not mounted");
    await start();
    await until(() => reads.includes(second) && handle.state.sessionId === second, "copy B GET did not start");
  }
  const sendMessage = (content: string) => {
    if (handle.state.copyWriteBlocked || handle.actions.copyWritesBlocked()) return false;
    void handle.actions.send(content);
    return true;
  };
  return {
    writes, sendMessage,
    send: (content = "synthetic draft only") => { void handle.actions.send(content); },
    upload: () => handle.actions.uploadFiles([new File(["synthetic"], "draft.txt")]),
    openCopyA, openCopyB, select, tap, posts, reads,
    releaseA: () => settle(readsA.release),
    releaseA2: () => settle(readsA2.release),
    releaseB: () => settle(readsB.release),
    releaseB2: () => settle(readsB2.release),
    swap: async () => {
      await settle(() => {
        client = { ...client, token: "synthetic-b" } as ApiClient;
        renderer.update(<Parent />);
      });
    },
    get state() { return handle.state; },
    get actions() { return handle.actions; },
  };
}

async function assertBlocked(ui: Awaited<ReturnType<typeof mount>>, id: string) {
  assert.equal(ui.state.sessionId, id);
  assert.equal(ui.actions.copyWritesBlocked(), true);
  await act(async () => {
    assert.equal(ui.sendMessage("draft stays"), false);
    ui.send("draft stays");
    await ui.upload();
    await tick();
  });
  assert.equal(ui.writes.filter(item => item.includes("/" + id + "/")).length, 0);
}

for (const timing of ["pending", "confirmed"] as const) {
  test("returning to unverified copy A stays blocked after copy B is " + timing, async context => {
    const ui = await mount(context);
    await ui.openCopyA();
    await ui.openCopyB();
    assert.equal(ui.posts.length, 2);
    assert.equal(ui.actions.copyWritesBlocked(), true);
    if (timing === "confirmed") {
      await ui.releaseB();
      await until(() => ui.state.detail?.id === second && !ui.state.loadingSession, "copy B did not confirm");
      assert.equal(ui.actions.copyWritesBlocked(), false);
    }
    await ui.tap(first);
    await until(() => ui.reads.filter(id => id === first).length === 2, "copy A return GET did not start");
    await ui.releaseA();
    if (timing === "pending") await ui.releaseB();
    await assertBlocked(ui, first);
    await ui.releaseA2();
    await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "copy A did not confirm");
    assert.equal(ui.state.detail?.researchSnapshot?.operationId, "operation-" + first);
    assert.equal(ui.actions.copyWritesBlocked(), false);
    assert.equal(ui.writes.filter(item => item.includes("/" + first + "/")).length, 0);
    await act(async () => { ui.send(); await ui.upload(); await tick(); });
    assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + first + "/messages")).length, 1);
    assert.equal(ui.posts.length, 2);
  });
}

test("a mismatched return GET for copy A does not paint after copy B opened", async context => {
  const ui = await mount(context, { replaceA: true });
  await ui.openCopyA();
  await ui.openCopyB();
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "copy A return GET did not start");
  await assertBlocked(ui, first);
  await ui.releaseA2();
  await ui.releaseA();
  await ui.releaseB();
  await until(() => !ui.state.loadingSession, "mismatched copy A did not settle");
  assert.notEqual(ui.state.detail?.researchSnapshot?.operationId, "another");
  assert.notEqual(ui.state.detail?.title, "wrong-destination");
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + first + "/messages")).length, 0);
  assert.equal(ui.posts.length, 2);
});

test("copy B stays blocked until its own GET matches after copy A is left pending", async context => {
  const ui = await mount(context);
  await ui.openCopyA();
  await ui.openCopyB();
  await assertBlocked(ui, second);
  await ui.releaseB();
  await until(() => ui.state.detail?.id === second && !ui.state.loadingSession, "copy B did not confirm");
  assert.equal(ui.state.detail?.researchSnapshot?.operationId, "operation-" + second);
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + second + "/messages")).length, 1);
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "copy A return GET did not start");
  await assertBlocked(ui, first);
  await ui.releaseA();
  await ui.releaseA2();
  await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "copy A did not confirm");
  assert.equal(ui.posts.length, 2);
});

test("interleaved returns keep each copy blocked until its own match", async context => {
  const ui = await mount(context);
  await ui.openCopyA();
  await ui.openCopyB();
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "copy A return GET did not start");
  await assertBlocked(ui, first);
  await ui.tap(second);
  await until(() => ui.reads.filter(id => id === second).length === 2, "copy B return GET did not start");
  await assertBlocked(ui, second);
  await ui.releaseB2();
  await until(() => ui.state.detail?.id === second && !ui.state.loadingSession, "copy B did not confirm");
  await act(async () => { ui.send("copy B"); await tick(); });
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 3, "copy A second return GET did not start");
  await assertBlocked(ui, first);
  await ui.releaseA();
  await ui.releaseA2();
  await ui.releaseB();
  assert.equal(ui.posts.length, 2);
});

test("an ordinary session stays writable while two copies are unverified", async context => {
  const ui = await mount(context);
  await ui.openCopyA();
  await ui.openCopyB();
  await ui.select(away);
  await until(() => ui.state.detail?.id === away && ui.state.detail.researchSnapshot === undefined,
    "ordinary session did not open");
  assert.equal(ui.actions.copyWritesBlocked(), false);
  await act(async () => { ui.send("ordinary"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + away + "/messages"]);
});

test("client swap after copy B opened still re-verifies copy A", async context => {
  const ui = await mount(context);
  await ui.openCopyA();
  await ui.openCopyB();
  await ui.swap();
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "copy A GET after client swap did not start");
  await assertBlocked(ui, first);
  await ui.releaseA2();
  await ui.releaseA();
  await ui.releaseB();
  await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "copy A did not confirm after client swap");
  assert.equal(ui.actions.copyWritesBlocked(), false);
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + first + "/messages")).length, 1);
  assert.equal(ui.posts.length, 2);
});
