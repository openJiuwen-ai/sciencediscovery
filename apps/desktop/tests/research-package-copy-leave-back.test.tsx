// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Leaving an unverified copy for an ordinary Session must keep the original
 * receipt. Returning from the sidebar has to re-read the destination and match
 * that receipt before a later click may send or upload.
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
const source = "snapshot-A";
const first = "copy-1";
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
    fetch: async () => { throw new Error("No network in the copy leave-back fixture"); },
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
  failFirstRead?: boolean;
  failSecondRead?: boolean;
  replaceSecond?: boolean;
} = {}) {
  const restore = browserStubs();
  const catalog = workspaceCatalog([source, away]);
  const refresh = gate(), firstRead = gate(), secondRead = gate();
  let copyReads = 0;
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
        firstRead.release();
        secondRead.release();
        await tick();
      });
      assert.deepEqual(errors, []);
    } finally { restore(); }
  });

  const client = {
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
      if (path === "/api/sessions/" + source + "/research-continuations" && method === "POST") {
        const requestId = JSON.parse(String(init?.body)).requestId as string;
        if (!requestId) throw new Error("Missing request id");
        posts.push(requestId);
        if (!operationIds.has(requestId)) operationIds.set(requestId, "copy-" + (operationIds.size + 1));
        const destination = operationIds.get(requestId)!;
        catalog.remember(destination).researchSnapshot = {
          role: "research_copy", operationId: "operation-" + destination, state: "ready",
          sessionIds: [destination], packageChecksum: "fixture", createdAt: timestamp,
        };
        return { state: "ready", id: "operation-" + destination, sourceSessionId: source,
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
          copyReads += 1;
          if (copyReads === 1) {
            await firstRead.promise;
            if (options.failFirstRead) throw new Error("synthetic target failure");
          } else if (copyReads === 2) {
            await secondRead.promise;
            if (options.failSecondRead) throw new Error("synthetic return failure");
          }
        }
        const row = catalog.remember(id);
        if (id !== source && !id.startsWith("copy-")) return { ...row, messages: [] };
        const replace = options.replaceSecond && id === first && copyReads === 2;
        return { ...row, messages: [], researchSnapshot: {
          role: id === source ? "imported_snapshot" : "research_copy",
          operationId: replace ? "another" : "operation-" + id, sessionIds: [id], createdAt: timestamp,
          state: "ready", packageChecksum: "fixture", continuationAvailable: id === source,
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
  await select(source);
  await until(() => handle.state.detail?.id === source && !!button(), "source snapshot not mounted");

  async function start() {
    const control = button();
    assert.ok(control && !control.props.disabled, "continue must be enabled on the current snapshot");
    await settle(() => { (control.props.onClick as () => void)(); });
  }
  async function enterNavigation() {
    await start();
    await until(() => refreshing, "copy did not enter workspace refresh");
    await settle(refresh.release);
    await until(() => reads.includes(first) && handle.state.sessionId === first, "destination GET did not start");
  }
  async function finishNavigation() {
    await settle(firstRead.release);
    await until(() => !handle.state.loadingSession, "destination did not settle");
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
    enterNavigation, finishNavigation,
    releaseFirstRead: () => settle(firstRead.release),
    releaseSecondRead: () => settle(secondRead.release),
    select, tap, posts, reads,
    get state() { return handle.state; },
    get actions() { return handle.actions; },
  };
}

async function leaveToOrdinary(ui: Awaited<ReturnType<typeof mount>>) {
  await ui.select(away);
  await until(() => ui.state.detail?.id === away && ui.state.detail.researchSnapshot === undefined,
    "ordinary session did not open");
  assert.equal(ui.state.copyWriteBlocked, false);
  assert.equal(ui.actions.copyWritesBlocked(), false);
  await act(async () => { ui.send("ordinary after leave"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + away + "/messages"]);
}

async function returnToCopy(ui: Awaited<ReturnType<typeof mount>>) {
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "second GET began");
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.loadingSession, true);
}

for (const phase of ["pending", "failed"] as const) {
  test("returning to an unverified copy stays blocked until the current GET matches: " + phase, async context => {
    const ui = await mount(context, { failFirstRead: phase === "failed" });
    await ui.enterNavigation();
    if (phase === "failed") await ui.finishNavigation();
    await leaveToOrdinary(ui);
    await returnToCopy(ui);
    assert.equal(ui.actions.copyWritesBlocked(), true);
    assert.equal(ui.state.detail?.id, undefined);
    await act(async () => {
      assert.equal(ui.sendMessage("draft stays"), false);
      ui.send("draft stays");
      await ui.upload();
      await tick();
    });
    assert.equal(ui.writes.filter(item => item.includes("/copy-1/")).length, 0);
    await ui.releaseSecondRead();
    if (phase === "pending") await ui.releaseFirstRead();
    await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "matching return GET did not open the copy");
    assert.equal(ui.state.detail?.researchSnapshot?.operationId, "operation-" + first);
    assert.equal(ui.actions.copyWritesBlocked(), false);
    assert.equal(ui.writes.filter(item => item.includes("/copy-1/messages")).length, 0, "verification must not auto-send");
    await act(async () => { ui.send(); await tick(); });
    assert.deepEqual(ui.writes.filter(item => item.includes("/messages")), [
      "POST /api/sessions/" + away + "/messages",
      "POST /api/sessions/" + first + "/messages",
    ]);
    await act(async () => { await ui.upload(); await tick(); });
    assert.equal(ui.writes.filter(item => item.includes("/workspace/upload")).length, 1);
    assert.equal(ui.posts.length, 1);
  });
}

test("a failed return GET keeps copy writes blocked", async context => {
  const ui = await mount(context, { failFirstRead: true, failSecondRead: true });
  await ui.enterNavigation();
  await ui.finishNavigation();
  await leaveToOrdinary(ui);
  await returnToCopy(ui);
  await ui.releaseSecondRead();
  await until(() => !ui.state.loadingSession, "failed return GET did not settle");
  assert.equal(ui.actions.copyWritesBlocked(), true);
  await act(async () => { ui.send(); await ui.upload(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/copy-1/")).length, 0);
  assert.equal(ui.posts.length, 1);
});

test("a mismatched return GET does not paint or restore copy writes", async context => {
  const ui = await mount(context, { failFirstRead: true, replaceSecond: true });
  await ui.enterNavigation();
  await ui.finishNavigation();
  await leaveToOrdinary(ui);
  await returnToCopy(ui);
  await act(async () => { ui.send(); await ui.upload(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/copy-1/")).length, 0);
  await ui.releaseSecondRead();
  await until(() => !ui.state.loadingSession, "mismatched return GET did not settle");
  assert.notEqual(ui.state.detail?.researchSnapshot?.operationId, "another");
  assert.notEqual(ui.state.detail?.title, "wrong-destination");
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + first + "/messages")).length, 0);
  assert.equal(ui.posts.length, 1);
});

test("a stale first GET after leaving and returning cannot unlock writes", async context => {
  const ui = await mount(context);
  await ui.enterNavigation();
  await leaveToOrdinary(ui);
  await returnToCopy(ui);
  await ui.releaseFirstRead();
  await act(tick);
  assert.equal(ui.actions.copyWritesBlocked(), true);
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/copy-1/messages")).length, 0);
  await ui.releaseSecondRead();
  await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "current return GET did not confirm the copy");
  assert.equal(ui.actions.copyWritesBlocked(), false);
  await act(async () => { ui.send(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + first + "/messages")).length, 1);
});

test("a confirmed copy can be left and opened again", async context => {
  const ui = await mount(context);
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.equal(ui.state.detail?.researchSnapshot?.operationId, "operation-" + first);
  await leaveToOrdinary(ui);
  await ui.tap(first);
  await until(() => ui.reads.filter(id => id === first).length === 2, "confirmed copy return GET began");
  await ui.releaseSecondRead();
  await until(() => ui.state.detail?.id === first && !ui.state.loadingSession, "confirmed copy did not reopen");
  assert.equal(ui.state.detail?.researchSnapshot?.operationId, "operation-" + first);
  assert.equal(ui.actions.copyWritesBlocked(), false);
  await act(async () => { ui.send("confirmed copy"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")), [
    "POST /api/sessions/" + away + "/messages",
    "POST /api/sessions/" + first + "/messages",
  ]);
  assert.equal(ui.posts.length, 1);
});
