// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * A research copy may already be the open Session while its destination GET is
 * still in flight. Writes must wait for that verification, keep the draft, and
 * must not be delayed into an automatic send after the GET lands.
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
    fetch: async () => { throw new Error("No network in the copy write-guard fixture"); },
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
  failFirstRead?: boolean; failRefresh?: boolean;
  replace?: "foreign" | "archived" | "project" | "branch";
} = {}) {
  const restore = browserStubs();
  const catalog = workspaceCatalog([source, away]);
  const refresh = gate(), target = gate();
  let firstReads = 0;
  const posts: string[] = [], reads: string[] = [], opened: string[] = [];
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
        target.release();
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
        if (options.failRefresh) throw new Error("synthetic list failure");
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      if (path.includes("/workspace/upload") && method === "POST") {
        writes.push(method + " " + path);
        return { errors: [], uploaded: [{ originalName: "notes.txt", path: "notes-1.txt", status: "uploaded" }] };
      }
      if (method !== "GET") {
        errors.push(method + " " + path);
        throw new Error("Unexpected write " + path);
      }
      const match = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (match) {
        const id = match[1]!;
        if (!catalog.sessions.has(id)) throw new Error("Unknown fixture session " + id);
        reads.push(id);
        if (id === first && posts.length && ++firstReads === 1) {
          await target.promise;
          if (options.failFirstRead) throw new Error("synthetic target failure");
        }
        const replace = id === first && posts.length && firstReads === (options.failRefresh || options.failFirstRead ? 2 : 1)
          ? options.replace : undefined;
        const row = catalog.remember(id);
        if (id !== source && !id.startsWith("copy-")) return { ...row, messages: [] };
        return { ...row, messages: [], researchSnapshot: {
          role: id === source ? "imported_snapshot" : "research_copy",
          operationId: replace === "foreign" ? "another" : "operation-" + id, sessionIds: [id], createdAt: timestamp,
          state: "ready", packageChecksum: "fixture", continuationAvailable: id === source,
        },
        ...(replace ? { title: "wrong-destination" } : {}),
        ...(replace === "archived" ? { archivedAt: timestamp } : {}),
        ...(replace === "project" ? { projectId: "another" } : {}),
        ...(replace === "branch" ? { conversationBranch: { sourceSessionId: source, sourceMessageId: "other" } } : {}) };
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
      onOpen={(id, owner) => { opened.push(id); void actions.openSession(id, undefined, owner); }}
      onRefresh={actions.refreshSessions} />;
  }
  function button() {
    return renderer.root.findAll((node: ReactTestInstance) =>
      node.type === "button" && String(node.props.children) === TEXT.researchPackage.continue)[0];
  }
  const select = (id: string) => settle(() => handle.actions.openSession(id, "p"));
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
    if (options.failRefresh) {
      await until(() => reads.includes(first), "verification GET did not start");
      return;
    }
    await until(() => reads.includes(first) && handle.state.sessionId === first, "destination GET did not start");
  }
  async function finishNavigation() {
    await settle(target.release);
    if (options.failRefresh) await until(() => handle.state.detail?.id === first, "verified copy was not opened");
    await until(() => !handle.state.loadingSession, "destination did not settle");
  }
  const sendMessage = (content: string, origin?: "auto_continue") => {
    if (handle.state.copyWriteBlocked || handle.actions.copyWritesBlocked()) return false;
    void handle.actions.send(content, origin);
    return true;
  };
  return {
    writes, sendMessage,
    send: (content = "synthetic draft only", origin?: "auto_continue") => { void handle.actions.send(content, origin); },
    upload: () => handle.actions.uploadFiles([new File(["draft"], "notes.txt")]),
    enterNavigation, finishNavigation, releaseFirstRead: () => settle(target.release),
    button, select, start, posts, opened, reads, operationIds,
    get state() { return handle.state; },
    get actions() { return handle.actions; },
  };
}

for (const state of ["pending", "failed", "ready"] as const) {
  test("copy navigation write guard " + state, async context => {
    const ui = await mount(context, state === "pending" ? { replace: "foreign" } : state === "failed" ? { failFirstRead: true } : {});
    await ui.enterNavigation();
    if (state !== "pending") await ui.finishNavigation();
    if (state === "pending") {
      assert.equal(ui.state.sessionId, first);
      assert.equal(ui.state.detail?.id, undefined);
      assert.equal(ui.state.loadingSession, true);
    } else if (state === "failed") {
      assert.equal(ui.state.sessionId, first);
      assert.equal(ui.state.detail?.id, undefined);
    } else {
      assert.equal(ui.state.detail?.id, first);
    }
    assert.equal(ui.state.copyWriteBlocked, state !== "ready");
    assert.equal(ui.actions.copyWritesBlocked(), state !== "ready");
    const draft = "synthetic draft only";
    await act(async () => {
      assert.equal(ui.sendMessage(draft), state === "ready");
      if (state !== "ready") ui.send(draft);
      await tick();
    });
    await act(async () => { await ui.upload(); await tick(); });
    const messageWrites = ui.writes.filter(item => item.includes("/messages"));
    const uploadWrites = ui.writes.filter(item => item.includes("/workspace/upload"));
    if (state === "ready") {
      assert.deepEqual(messageWrites, ["POST /api/sessions/" + first + "/messages"]);
      assert.equal(uploadWrites.length, 1);
      assert.match(uploadWrites[0]!, /\/api\/sessions\/copy-1\/workspace\/upload/);
    } else {
      assert.deepEqual(messageWrites, []);
      assert.deepEqual(uploadWrites, []);
    }
  });
}

test("copy navigation drops an early auto-send instead of delaying it", async context => {
  const ui = await mount(context);
  await ui.enterNavigation();
  assert.equal(ui.sendMessage("auto continue", "auto_continue"), false);
  await act(async () => { ui.send("auto continue", "auto_continue"); await tick(); });
  assert.equal(ui.writes.length, 0);
  await ui.finishNavigation();
  await act(tick);
  assert.equal(ui.writes.filter(item => item.includes("/messages")).length, 0,
    "a send refused during verification must not fire after the copy is ready");
  await act(async () => {
    assert.equal(ui.sendMessage("typed after ready"), true);
    await tick();
  });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + first + "/messages"]);
});

test("same-row retry stays blocked until the copy GET succeeds", async context => {
  const ui = await mount(context, { failFirstRead: true });
  await ui.enterNavigation();
  await ui.finishNavigation();
  await act(async () => { ui.send(); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")), []);
  await ui.select(first);
  await until(() => ui.state.detail?.id === first, "retried copy did not open");
  assert.equal(ui.state.copyWriteBlocked, false);
  await act(async () => { ui.send(); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + first + "/messages"]);
  assert.equal(ui.posts.length, 1);
});

test("switching away from a pending copy restores ordinary writes", async context => {
  const ui = await mount(context, { replace: "foreign" });
  await ui.enterNavigation();
  await ui.select(away);
  await until(() => ui.state.detail?.id === away, "ordinary session did not open");
  assert.equal(ui.state.copyWriteBlocked, false);
  await act(async () => { ui.send("ordinary after switch"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + away + "/messages"]);
});

test("a mismatched copy returns to the source and keeps the original request", async context => {
  const ui = await mount(context, { replace: "foreign" });
  await ui.enterNavigation();
  await ui.releaseFirstRead();
  await until(() => ui.state.detail?.id === source, "mismatch did not return to the source");
  assert.equal(ui.state.copyWriteBlocked, false);
  await ui.select(away);
  await until(() => ui.state.detail?.id === away, "ordinary session did not open after mismatch");
  await act(async () => { ui.send("ordinary after mismatch"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + away + "/messages"]);
  assert.equal(ui.posts.length, 1);
});

test("ordinary conversation send is unchanged", async context => {
  const ui = await mount(context);
  await ui.select(away);
  await until(() => ui.state.detail?.id === away && ui.state.detail.researchSnapshot === undefined,
    "ordinary session row was not loaded");
  assert.equal(ui.state.copyWriteBlocked, false);
  await act(async () => { ui.send("ordinary conversation"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + away + "/messages"]);
});
