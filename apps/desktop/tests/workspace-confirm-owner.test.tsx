// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * A delete confirmation belongs to the client that opened it. After that
 * client is replaced or the hook unmounts, the dialog must disappear and the
 * old accept callback must not send DELETE, clear a draft, navigate, or report
 * the old error. The current client still confirms, deletes, and reports.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { readDraft, removeDraft, writeDraft } from "../src/app/draft-store.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import type { Project } from "../src/api/types.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { catalogSession, workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const tick = () => new Promise<void>((done) => setTimeout(done, 0));
const draftText = "kept draft";
const project: Project = { id: "p", name: "P", createdAt: "2026-01-01T00:00:00.000Z", remoteRunnerHostIds: [], settingsOverrides: {} };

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
    fetch: async () => { throw new Error("No network in the confirm owner fixture"); },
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
  let holdDelete = false;
  let deleteGate = gate();
  let failDelete = false;
  let renderer!: ReactTestRenderer;
  let handle!: ReturnType<typeof useWorkspace>;
  let client!: ApiClient;
  const rejectAuth = () => undefined;

  const makeClient = (label: string) => ({
    token: "",
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      reads.push(label + " " + method + " " + path);
      if (label === "A" && holdDelete && method === "DELETE"
        && (path === "/api/sessions/listed" || path === "/api/projects/p")) {
        await deleteGate.promise;
        if (failDelete) throw new ApiRequestError("Old delete failed", 503);
        return { deleted: path.endsWith("/p") ? "p" : "listed" };
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      const match = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (match && method === "GET") return { ...catalog.remember(match[1]!), messages: [] };
      if (method === "DELETE") return { deleted: path.split("/").at(-1) };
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
      deleteGate.release();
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
    holdDelete(fail = false) {
      holdDelete = true;
      failDelete = fail;
      deleteGate = gate();
    },
    releaseDelete: () => settle(() => deleteGate.release()),
    saveDraft() { writeDraft("listed", { text: draftText }); },
    draftSaved: () => readDraft("listed").text === draftText,
    swap: async () => {
      client = makeClient("B");
      await settle(() => { renderer.update(React.createElement(Parent, { current: client })); });
      await settle(() => handle.actions.refreshSessions());
      await settle(() => handle.actions.openSession("listed", "p"));
      await until(() => handle.state.detail?.id === "listed", "replacement session did not open");
    },
    unmount: () => settle(() => renderer.unmount()),
    start: (work: () => Promise<void> | void) => {
      let pending!: Promise<void>;
      act(() => { pending = Promise.resolve(work()); });
      return pending;
    },
  };
}

test("a session delete confirmation disappears after client swap and cannot send", async (context) => {
  const ui = await mount(context);
  await settle(() => ui.actions.deleteSession(catalogSession("listed")));
  assert.ok(ui.state.confirm);
  const accept = ui.state.confirm!.onAccept;
  await ui.swap();
  assert.equal(ui.state.confirm, undefined);
  const before = ui.reads.length;
  await ui.start(() => accept());
  await settle();
  assert.equal(ui.reads.slice(before).some(item => item.includes("DELETE")), false);
  assert.equal(ui.state.sessionId, "listed");
});

test("a project delete confirmation disappears after client swap and cannot send", async (context) => {
  const ui = await mount(context);
  await settle(() => ui.actions.deleteProject(project));
  assert.equal(ui.state.confirm?.requireTypedName, "P");
  const accept = ui.state.confirm!.onAccept;
  await ui.swap();
  assert.equal(ui.state.confirm, undefined);
  const before = ui.reads.length;
  await ui.start(() => accept());
  await settle();
  assert.equal(ui.reads.slice(before).some(item => item.includes("DELETE")), false);
  assert.equal(ui.state.sessionId, "listed");
});

test("a delayed project delete after client swap keeps the reopened session and draft", async (context) => {
  const ui = await mount(context);
  await settle(() => ui.actions.deleteProject(project));
  ui.holdDelete();
  const pending = ui.start(() => ui.state.confirm!.onAccept());
  await settle();
  await ui.swap();
  ui.saveDraft();
  const before = ui.reads.length;
  await ui.releaseDelete();
  await pending;
  await settle();
  assert.equal(ui.state.sessionId, "listed");
  assert.equal(ui.draftSaved(), true);
  assert.equal(ui.reads.slice(before).some(item => item.startsWith("A ")), false);
});

test("a delayed project delete failure after client swap does not toast the old error", async (context) => {
  const ui = await mount(context);
  await settle(() => ui.actions.deleteProject(project));
  ui.holdDelete(true);
  const pending = ui.start(() => ui.state.confirm!.onAccept());
  await settle();
  await ui.swap();
  await ui.releaseDelete();
  await pending;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old delete failed")), false);
  assert.equal(ui.state.sessionId, "listed");
});

test("unmounting during a project delete does not clear the saved draft", async (context) => {
  const ui = await mount(context);
  ui.saveDraft();
  await settle(() => ui.actions.deleteProject(project));
  ui.holdDelete();
  const pending = ui.start(() => ui.state.confirm!.onAccept());
  await settle();
  await ui.unmount();
  await ui.releaseDelete();
  await pending;
  await settle();
  assert.equal(ui.draftSaved(), true);
});

test("the current client still deletes after confirmation and reports a failure", async (context) => {
  const ui = await mount(context);
  ui.saveDraft();
  await settle(() => ui.actions.deleteProject(project));
  assert.equal(ui.state.confirm?.requireTypedName, "P");
  ui.holdDelete();
  const pending = ui.start(() => ui.state.confirm!.onAccept());
  await settle();
  await ui.releaseDelete();
  await pending;
  await settle();
  assert.equal(ui.state.sessionId, undefined);
  assert.equal(ui.draftSaved(), false);

  await settle(() => ui.actions.openSession("listed", "p"));
  await until(() => ui.state.detail?.id === "listed", "session did not reopen for the failure case");
  await settle(() => ui.actions.deleteSession(catalogSession("listed")));
  ui.holdDelete(true);
  const failed = ui.start(() => ui.state.confirm!.onAccept());
  await settle();
  await ui.releaseDelete();
  await failed;
  await settle();
  assert.equal(ui.state.toasts.some(toast => toast.message.includes("Old delete failed")), true);
  assert.equal(ui.state.sessionId, "listed");
});
