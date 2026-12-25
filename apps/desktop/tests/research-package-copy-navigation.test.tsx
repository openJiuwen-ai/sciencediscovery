// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Mount the real workspace hook and copy component with App.tsx's prop wiring.
 * Only the transport, session records and browser globals are synthetic.
 * No boot, Electron, network, or native input. Interactions after a commit always
 * inspect the current renderer tree, never a stale button captured before navigation.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const source = "snapshot-A";
const first = "copy-1";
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
    fetch: async () => { throw new Error("No network in the copy navigation fixture"); },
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
  failFirstRead?: boolean; failRefresh?: boolean; preload?: boolean;
  replace?: "foreign" | "archived" | "project" | "branch";
} = {}) {
  const restore = browserStubs();
  const catalog = workspaceCatalog([source]);
  const refresh = gate(), target = gate();
  let firstReads = 0;
  const painted: string[] = [];
  const posts: string[] = [], reads: string[] = [], opened: string[] = [];
  const operationIds = new Map<string, string>();
  const errors: string[] = [];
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
        // The list (or the separate fallback GET) saw the expected copy.
        // Only the navigation read sees the replacement.
        const replace = id === first && posts.length && firstReads === (options.failRefresh || options.failFirstRead ? 2 : 1)
          ? options.replace : undefined;
        return { ...catalog.remember(id), messages: [], researchSnapshot: {
          role: id === source ? "imported_snapshot" : "research_copy",
          operationId: replace === "foreign" ? "another" : "operation-" + id, sessionIds: [id], createdAt: timestamp,
          state: "ready", packageChecksum: "fixture", continuationAvailable: id === source,
        }, ...(id === first && !posts.length ? { title: "cached-preview" } : {}),
        ...(replace ? { title: "wrong-destination" } : {}),
        ...(replace === "archived" ? { archivedAt: timestamp } : {}),
        ...(replace === "project" ? { projectId: "another" } : {}),
        ...(replace === "branch" ? { conversationBranch: { sourceSessionId: source, sourceMessageId: "other" } } : {}) };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return []; // No runs, files, artifacts, review tasks or models.
    },
  } as unknown as ApiClient;

  function Parent() {
    handle = useWorkspace(client, rejectAuth);
    const { state, actions } = handle;
    if (posts.length && state.detail?.id === first) painted.push(state.detail.title);
    return <ResearchPackage client={client} request={undefined} projects={state.projects} detail={state.detail}
      onOpen={(id, owner) => { opened.push(id); void actions.openSession(id, undefined, owner); }}
      onRefresh={actions.refreshSessions} />;
  }
  function button() {
    return renderer.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.researchPackage.continue)[0];
  }
  const select = (id: string) => settle(() => handle.actions.openSession(id, "p"));
  // A sidebar gesture does not wait for a pending request. Never await that
  // request here: the test controls the exact time its response is released.
  const tap = (id: string) => settle(() => { void handle.actions.openSession(id, "p"); });
  await settle(() => { renderer = create(<Parent />); });
  if (options.preload) {
    catalog.remember(first);
    await select(first);
    assert.equal(handle.state.detail?.title, "cached-preview");
    reads.length = 0;
  }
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
    assert.equal(handle.state.detail?.id, source);
    assert.equal(button()?.props.disabled, true, "old button must stay disabled while refreshing");
    assert.deepEqual(opened, []);
    assert.equal(posts.length, 1);
    await settle(refresh.release);
    if (options.failRefresh) {
      // The list failed. Do not leave the source until a separate detail
      // read has proved which operation owns the destination.
      await until(() => reads.includes(first), "verification GET did not start");
      assert.equal(handle.state.detail?.id, source);
      assert.equal(button()?.props.disabled, true);
      assert.deepEqual(opened, []);
      return;
    }
    await until(() => reads.includes(first) && handle.state.sessionId === first, "destination GET did not start");
    assert.equal(handle.state.loadingSession, true);
    assert.equal(handle.state.detail, undefined, "clearSession must drop source detail before waiting for GET");
    assert.equal(button(), undefined, "no old button may be clickable during the destination read");
    await act(tick);
    assert.equal(button(), undefined);
    assert.deepEqual(opened, [first]);
    assert.equal(posts.length, 1);
  }
  async function finishNavigation() {
    await settle(target.release);
    if (options.failRefresh) await until(() => handle.state.detail?.id === first, "verified copy was not opened");
    await until(() => !handle.state.loadingSession, "destination did not settle");
    assert.equal(posts.length, 1);
    assert.equal(operationIds.size, 1);
    assert.equal(button(), undefined);
  }
  return { enterNavigation, finishNavigation, releaseFirstRead: () => settle(target.release),
    button, select, tap, start, posts, opened, reads, operationIds, painted,
    get state() { return handle.state; } };
}

async function verifyCopyOwnership(context: TestContext, options: {
  replace: "foreign" | "archived" | "project" | "branch";
  failRefresh?: true;
  failFirstRead?: true;
}) {
  const ui = await mount(context, options);
  await ui.enterNavigation();
  await ui.releaseFirstRead();
  if (options.failFirstRead) await ui.select(first);
  await until(() => !ui.state.loadingSession, "destination read is still pending");
  assert.deepEqual(ui.painted, [], "the replacement was rendered");
  assert.equal(ui.state.detail?.id, source);
  await ui.start();
  await until(() => ui.state.detail?.id === first, "the corrected original copy must open");
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.operationIds.size, 1);
}

test("copy final detail verifies ownership replace=foreign", async context => {
  await verifyCopyOwnership(context, { replace: "foreign" });
});
test("copy final detail verifies ownership replace=archived", async context => {
  await verifyCopyOwnership(context, { replace: "archived" });
});
test("copy final detail verifies ownership replace=project", async context => {
  await verifyCopyOwnership(context, { replace: "project" });
});
test("copy final detail verifies ownership replace=branch", async context => {
  await verifyCopyOwnership(context, { replace: "branch" });
});
test("copy final detail verifies ownership replace=foreign failRefresh", async context => {
  await verifyCopyOwnership(context, { replace: "foreign", failRefresh: true });
});
test("copy final detail verifies ownership replace=foreign failFirstRead", async context => {
  await verifyCopyOwnership(context, { replace: "foreign", failFirstRead: true });
});

test("copy final detail does not paint or consume a cached ready receipt before GET", async context => {
  const ui = await mount(context, { preload: true, failFirstRead: true });
  await ui.enterNavigation();
  await ui.releaseFirstRead();
  assert.deepEqual(ui.painted, []);
  await ui.select(source);
  await ui.start();
  await until(() => ui.state.detail?.id === first, "the original copy must open");
  assert.equal(ui.posts.length, 1);
});

test("refresh disables the source and a pending destination GET removes it before navigation completes", async (context) => {
  const ui = await mount(context);
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.equal(ui.state.detail?.id, first);
  assert.deepEqual(ui.opened, [first]);
  assert.deepEqual([...ui.state.toasts], []);
});

test("repeated taps on the loading destination reuse the in-flight detail GET and never copy again", async (context) => {
  const ui = await mount(context);
  await ui.enterNavigation();
  assert.equal(ui.reads.filter((id) => id === first).length, 1);
  const before = [...ui.reads];
  await ui.tap(first);
  await ui.tap(first);
  assert.deepEqual(ui.reads, before, "a loading row must not issue a second detail GET");
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.loadingSession, true);
  assert.equal(Boolean(ui.state.detail), false);
  assert.equal(ui.button(), undefined);
  await ui.finishNavigation();
  assert.equal(ui.state.detail?.id, first);
  assert.deepEqual(ui.reads, before);
  assert.deepEqual([...ui.state.toasts], []);
});

test("reselecting an already loaded copy does not read or create it again", async (context) => {
  const ui = await mount(context);
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.equal(ui.state.detail?.id, first);
  const before = [...ui.reads];
  await ui.select(first);
  await ui.select(first);
  assert.deepEqual(ui.reads, before, "an already loaded row must not issue a detail GET");
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.state.loadingSession, false);
  assert.equal(ui.button(), undefined);
});

test("after a failed target GET, reselecting the same row retries once without a new copy POST", async (context) => {
  const ui = await mount(context, { failFirstRead: true });
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.ok(ui.state.toasts.some((toast) => toast.message === "synthetic target failure"));
  assert.equal(Boolean(ui.state.detail), false);
  assert.ok(ui.state.sessionsByProject.p?.some((session) => session.id === first));
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.loadingSession, false);
  const before = [...ui.reads];
  await ui.select(first);
  assert.deepEqual(ui.reads, [...before, first], "the failed row must issue exactly one fresh detail GET");
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.state.loadingSession, false);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.operationIds.size, 1);
  await ui.select(first);
  assert.deepEqual(ui.reads, [...before, first], "a successful retry must clear the need for another read");
  assert.equal(ui.posts.length, 1);
  await ui.select(source);
  assert.equal(ui.button()?.props.disabled, false);
  await ui.select(first);
  assert.equal(ui.state.detail?.id, first);
  assert.deepEqual(ui.reads, [...before, first, source, first]);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.operationIds.size, 1);
});

test("a stale failed GET after leaving and re-entering the same row cannot poison the newer success", async (context) => {
  const ui = await mount(context, { failFirstRead: true });
  await ui.enterNavigation();
  const before = [...ui.reads];
  // Only the first copy-1 GET is blocked. Open the source, then let a fresh
  // copy-1 GET complete while the old response is still outstanding.
  await ui.select(source);
  assert.equal(ui.state.detail?.id, source);
  await ui.select(first);
  assert.deepEqual(ui.reads, [...before, source, first]);
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.state.loadingSession, false);
  assert.deepEqual([...ui.state.toasts], []);
  await ui.releaseFirstRead();
  assert.ok(!ui.state.toasts.some((toast) => toast.message === "synthetic target failure"),
    "a stale failure for the same ID must not be reported after a newer success");
  assert.equal(ui.state.sessionId, first);
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.state.loadingSession, false);
  await ui.select(first);
  assert.deepEqual(ui.reads, [...before, source, first], "a stale failure must not re-arm retry");
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.operationIds.size, 1);
});

test("after deliberate return to the snapshot a new continue gesture gets a distinct request and copy", async (context) => {
  const ui = await mount(context);
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.equal(ui.state.detail?.id, first);
  await ui.select(source);
  assert.equal(ui.button()?.props.disabled, false);
  await ui.start();
  await until(() => ui.state.detail?.id === "copy-2", "explicit second copy did not open");
  assert.deepEqual(ui.opened, [first, "copy-2"]);
  assert.equal(ui.posts.length, 2);
  assert.equal(new Set(ui.posts).size, 2);
  assert.equal(ui.operationIds.size, 2);
});

test("a list refresh failure is surfaced by the real workspace and does not repeat the copy POST", async (context) => {
  const ui = await mount(context, { failRefresh: true });
  await ui.enterNavigation();
  await ui.finishNavigation();
  assert.ok(ui.state.toasts.some((toast) => toast.message === "synthetic list failure"));
  assert.equal(ui.state.detail?.id, first);
  assert.equal(ui.posts.length, 1);
});
