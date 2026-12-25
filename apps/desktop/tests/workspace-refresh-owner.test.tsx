// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * A session-list refresh belongs to the client that started it. After that
 * client is replaced or the hook unmounts, the old callback must not start
 * later reads, write the new listing, or surface the old error. The current
 * client still reports its own failure, and the newest same-client read wins.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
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
    fetch: async () => { throw new Error("No network in the refresh owner fixture"); },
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

async function settle(change: () => void | Promise<void> = () => undefined) {
  await act(async () => { await change(); await tick(); });
}

async function mount(context: TestContext) {
  const restore = browserStubs();
  const catalog = workspaceCatalog(["listed"]);
  const reads: string[] = [];
  let holdProjects = false;
  let projectGate = gate();
  let failProjects = false;
  let projectTitle = "P";
  let renderer!: ReactTestRenderer;
  let handle!: ReturnType<typeof useWorkspace>;
  let client!: ApiClient;

  const rejectAuth = () => undefined;
  const makeClient = (label: string) => ({
    token: "",
    owner: label,
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      reads.push(label + " " + method + " " + path);
      if (path === "/api/projects" && method === "GET" && holdProjects && label === "A") {
        await projectGate.promise;
        if (failProjects) throw new ApiRequestError("Old workspace refresh failed", 503);
        return [{ id: "retired", name: "Old folder", createdAt: "2026-01-01T00:00:00.000Z", remoteRunnerHostIds: [], settingsOverrides: {} }];
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) {
        if (path === "/api/projects" && Array.isArray(listed) && listed[0]) {
          return [{ ...listed[0], name: projectTitle }];
        }
        return listed;
      }
      if (path === "/api/projects/retired/sessions?state=all") return [];
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      if (method !== "GET" && path !== "/api/inbox") throw new Error("Unexpected write " + path);
      return [];
    },
  }) as unknown as ApiClient;

  client = makeClient("A");
  function Parent({ current }: { current: ApiClient }) {
    handle = useWorkspace(current, rejectAuth);
    return null;
  }

  context.after(async () => {
    try {
      projectGate.release();
      await act(async () => { renderer?.unmount(); await tick(); });
    } finally { restore(); }
  });

  await settle(() => { renderer = create(React.createElement(Parent, { current: client })); });
  await settle(() => handle.actions.refreshSessions());
  return {
    reads,
    get state() { return handle.state; },
    hold() {
      holdProjects = true;
      failProjects = false;
      projectGate = gate();
    },
    unhold() { holdProjects = false; },
    fail() { failProjects = true; },
    release: () => settle(() => projectGate.release()),
    swap: async (refresh = true) => {
      client = makeClient("B");
      projectTitle = "P";
      await settle(() => { renderer.update(React.createElement(Parent, { current: client })); });
      if (refresh) await settle(() => handle.actions.refreshSessions());
    },
    unmount: () => settle(() => renderer.unmount()),
    refresh: () => {
      let pending!: ReturnType<typeof handle.actions.refreshSessions>;
      act(() => { pending = handle.actions.refreshSessions(); });
      return pending;
    },
    rename: (name: string) => { projectTitle = name; },
  };
}

test("a successful project list after client swap does not start old session reads", async (context) => {
  const ui = await mount(context);
  ui.hold();
  const pending = ui.refresh();
  await settle();
  await ui.swap();
  const before = ui.reads.length;
  await ui.release();
  await pending;
  await settle();
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ") && item.includes("/sessions")), false);
  assert.equal(ui.state.projects.some(project => project.id === "retired"), false);
});

test("a failed project list after client swap does not toast the old error", async (context) => {
  const ui = await mount(context);
  ui.hold();
  ui.fail();
  const pending = ui.refresh();
  await settle();
  await ui.swap();
  await ui.release();
  await pending;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old workspace refresh failed")), false);
});

test("a client swap without a new refresh still drops the old project list", async (context) => {
  const ui = await mount(context);
  ui.hold();
  const pending = ui.refresh();
  await settle();
  await ui.swap(false);
  const before = ui.reads.length;
  await ui.release();
  await pending;
  await settle();
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ") && item.includes("/sessions")), false);
  assert.equal(ui.state.projects.some(project => project.id === "retired"), false);
});

test("unmounting during a project list does not start later session reads", async (context) => {
  const ui = await mount(context);
  ui.hold();
  const pending = ui.refresh();
  await settle();
  await ui.unmount();
  const before = ui.reads.length;
  await ui.release();
  await pending;
  await settle();
  assert.equal(ui.reads.slice(before).some(item => item.includes("/sessions")), false);
});

test("the current client still reports a listing failure", async (context) => {
  const ui = await mount(context);
  ui.hold();
  ui.fail();
  const pending = ui.refresh();
  await settle();
  await ui.release();
  await pending;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old workspace refresh failed")), true);
});

test("the newest same-client refresh keeps the later listing", async (context) => {
  const ui = await mount(context);
  ui.hold();
  const older = ui.refresh();
  await settle();
  ui.unhold();
  ui.rename("Newer");
  await settle(() => ui.refresh());
  await ui.release();
  await older;
  await settle();
  assert.equal(ui.state.projects[0]?.name, "Newer");
});
