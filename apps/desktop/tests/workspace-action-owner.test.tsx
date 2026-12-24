// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Archive, restore and rename belong to the client that started them. After
 * that client is replaced or the hook unmounts, the old reply must not claim a
 * refresh ticket, rewrite the open Session, clear a draft, navigate away, or
 * surface the old error. The current client still completes those actions.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { DRAFT_STORAGE_PREFIX, readDraft, removeDraft, writeDraft } from "../src/app/draft-store.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { catalogSession, workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const tick = () => new Promise<void>((done) => setTimeout(done, 0));
const draftText = "kept draft";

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
    fetch: async () => { throw new Error("No network in the action owner fixture"); },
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

async function until(condition: () => boolean, label: string) {
  for (let turn = 0; turn < 50 && !condition(); turn++) await act(tick);
  assert.ok(condition(), label);
}

async function mount(context: TestContext) {
  const restore = browserStubs();
  const catalog = workspaceCatalog(["listed"]);
  const reads: string[] = [];
  let holdWrite = false;
  let writeGate = gate();
  let failWrite = false;
  let holdProjects = false;
  let projectGate = gate();
  let renderer!: ReactTestRenderer;
  let handle!: ReturnType<typeof useWorkspace>;
  let client!: ApiClient;
  const rejectAuth = () => undefined;

  const makeClient = (label: string) => ({
    token: "",
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      reads.push(label + " " + method + " " + path);
      if (label === "A" && holdWrite && (
        (method === "POST" && (path.endsWith("/archive") || path.endsWith("/restore")))
        || (method === "PATCH" && path === "/api/sessions/listed")
      )) {
        await writeGate.promise;
        if (failWrite) throw new ApiRequestError("Old session write failed", 503);
        const archived = path.endsWith("/archive");
        return {
          ...catalogSession("listed"),
          title: method === "PATCH" ? "Earlier synthetic name" : "Session listed",
          ...(archived ? { archivedAt: "2026-01-02T00:00:00.000Z" } : {}),
        };
      }
      if (path === "/api/projects" && method === "GET" && holdProjects && label === "B") {
        await projectGate.promise;
        const listed = catalog.reply(path, method);
        return listed;
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      const match = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (match && method === "GET") return { ...catalog.remember(match[1]!), messages: [] };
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
      writeGate.release();
      projectGate.release();
      removeDraft("listed");
      await act(async () => { renderer?.unmount(); await tick(); });
    } finally { restore(); }
  });

  await settle(() => { renderer = create(React.createElement(Parent, { current: client })); });
  await settle(() => handle.actions.refreshSessions());
  await settle(() => handle.actions.openSession("listed", "p"));
  await until(() => handle.state.detail?.id === "listed", "listed session did not open");
  return {
    reads,
    get state() { return handle.state; },
    get actions() { return handle.actions; },
    holdWrite(fail = false) {
      holdWrite = true;
      failWrite = fail;
      writeGate = gate();
    },
    holdProjects() {
      holdProjects = true;
      projectGate = gate();
    },
    releaseWrite: () => settle(() => writeGate.release()),
    releaseProjects: () => settle(() => projectGate.release()),
    saveDraft() {
      writeDraft("listed", { text: draftText });
    },
    draftSaved: () => readDraft("listed").text === draftText
      && (globalThis.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}.listed`) ?? "").includes(draftText),
    swap: async () => {
      client = makeClient("B");
      await settle(() => { renderer.update(React.createElement(Parent, { current: client })); });
      await settle(() => handle.actions.refreshSessions());
      await settle(() => handle.actions.openSession("listed", "p"));
      await until(() => handle.state.detail?.id === "listed", "replacement session did not open");
    },
    unmount: () => settle(() => renderer.unmount()),
    start: (work: () => Promise<void>) => {
      let pending!: Promise<void>;
      act(() => { pending = work(); });
      return pending;
    },
  };
}

test("a delayed archive after client swap keeps the reopened session and draft", async (context) => {
  const ui = await mount(context);
  ui.holdWrite();
  const pending = ui.start(() => ui.actions.archiveSession(catalogSession("listed")));
  await settle();
  await ui.swap();
  ui.saveDraft();
  const before = ui.reads.length;
  await ui.releaseWrite();
  await pending;
  await settle();
  assert.equal(ui.state.sessionId, "listed");
  assert.equal(ui.state.detail?.id, "listed");
  assert.equal(ui.draftSaved(), true);
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ")), false);
});

test("a delayed restore after client swap does not rewrite the current title", async (context) => {
  const ui = await mount(context);
  ui.holdWrite();
  const pending = ui.start(() => ui.actions.restoreSession({ id: "listed" }));
  await settle();
  await ui.swap();
  const before = ui.reads.length;
  await ui.releaseWrite();
  await pending;
  await settle();
  assert.equal(ui.state.detail?.title, "Session listed");
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ")), false);
});

test("a delayed rename after client swap does not steal the current refresh or paint the old title", async (context) => {
  const ui = await mount(context);
  ui.holdWrite();
  const pending = ui.start(() => ui.actions.renameSession(catalogSession("listed"), "Earlier synthetic name"));
  await settle();
  await ui.swap();
  ui.holdProjects();
  const refresh = ui.start(() => ui.actions.refreshSessions());
  await settle();
  const before = ui.reads.length;
  await ui.releaseWrite();
  await pending;
  await settle();
  assert.equal(ui.state.detail?.title, "Session listed");
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ")), false);
  await ui.releaseProjects();
  await refresh;
  await settle();
  assert.equal(ui.state.projects[0]?.id, "p");
});

test("a delayed rename failure after client swap does not toast the old error", async (context) => {
  const ui = await mount(context);
  ui.holdWrite(true);
  const pending = ui.start(() => ui.actions.renameSession(catalogSession("listed"), "Earlier synthetic name"));
  await settle();
  await ui.swap();
  await ui.releaseWrite();
  await pending;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old session write failed")), false);
});

test("unmounting during archive does not clear the saved draft", async (context) => {
  const ui = await mount(context);
  ui.saveDraft();
  ui.holdWrite();
  const pending = ui.start(() => ui.actions.archiveSession(catalogSession("listed")));
  await settle();
  await ui.unmount();
  await ui.releaseWrite();
  await pending;
  await settle();
  assert.equal(ui.draftSaved(), true);
});

test("the current client still archives the open session and reports a rename failure", async (context) => {
  const ui = await mount(context);
  ui.saveDraft();
  ui.holdWrite();
  const archive = ui.start(() => ui.actions.archiveSession(catalogSession("listed")));
  await settle();
  await ui.releaseWrite();
  await archive;
  await settle();
  assert.equal(ui.state.sessionId, undefined);
  assert.equal(ui.draftSaved(), false);

  ui.holdWrite(true);
  const rename = ui.start(() => ui.actions.renameSession(catalogSession("listed"), "Earlier synthetic name"));
  await settle();
  await ui.releaseWrite();
  await rename;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old session write failed")), true);
});
