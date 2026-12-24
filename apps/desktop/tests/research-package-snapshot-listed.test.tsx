// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * A sidebar row already marked imported_snapshot must refuse writes from the
 * moment it is selected, including while its detail GET is pending or failed.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const source = "snapshot-A";
const away = "away";
const copy = "copy-1";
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
    fetch: async () => { throw new Error("No network in the listed snapshot fixture"); },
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

async function mount(context: TestContext, options: { failRead?: boolean } = {}) {
  const restore = browserStubs();
  const catalog = workspaceCatalog([source, away, copy]);
  catalog.remember(source).researchSnapshot = {
    role: "imported_snapshot", state: "ready", sessionIds: [source],
    packageChecksum: "fixture", operationId: "source", createdAt: timestamp, continuationAvailable: true,
  };
  catalog.remember(copy).researchSnapshot = {
    role: "research_copy", state: "ready", sessionIds: [copy],
    packageChecksum: "fixture", operationId: "operation-" + copy, createdAt: timestamp,
  };
  const snapshotRead = gate();
  const writes: string[] = [];
  const errors: string[] = [];
  let holdSnapshot = false;
  let renderer!: ReactTestRenderer;
  let handle!: ReturnType<typeof useWorkspace>;
  context.after(async () => {
    try {
      await act(async () => {
        renderer?.unmount();
        snapshotRead.release();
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
      if (method === "POST" && (path.includes("/messages") || path.includes("/workspace/upload"))) {
        writes.push(method + " " + path);
        if (path.includes("/workspace/upload")) {
          return { uploaded: [{ originalName: "draft.txt", path: "draft.txt", status: "uploaded" }], errors: [] };
        }
        return new Promise(() => {});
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
        if (id === source && holdSnapshot) {
          await snapshotRead.promise;
          if (options.failRead) throw new Error("synthetic snapshot failure");
        }
        const row = catalog.remember(id);
        if (id === away) return { ...row, messages: [] };
        return { ...row, messages: [], researchSnapshot: row.researchSnapshot };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return [];
    },
  } as unknown as ApiClient;

  function Parent() {
    handle = useWorkspace(client, () => { errors.push("unexpected authorization failure"); });
    return null;
  }
  await settle(() => { renderer = create(<Parent />); });
  await settle(() => handle.actions.refreshSessions());
  await until(() => (handle.state.sessionsByProject.p ?? []).some(row => row.id === source
    && row.researchSnapshot?.role === "imported_snapshot"), "listed snapshot missing");
  return {
    writes,
    send: (content = "synthetic draft only") => { void handle.actions.send(content); },
    upload: () => handle.actions.uploadFiles([new File(["synthetic"], "draft.txt")]),
    select: (id: string) => settle(() => handle.actions.openSession(id, "p")),
    tap: (id: string) => settle(() => { void handle.actions.openSession(id, "p"); }),
    holdSnapshot: () => { holdSnapshot = true; },
    releaseSnapshot: () => settle(snapshotRead.release),
    get state() { return handle.state; },
  };
}

test("selecting a listed snapshot refuses writes while its detail GET is pending", async context => {
  const ui = await mount(context);
  await ui.select(away);
  await until(() => ui.state.detail?.id === away, "ordinary session did not open");
  await act(async () => { ui.send("ordinary"); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/messages")).length, 1);
  ui.holdSnapshot();
  await ui.tap(source);
  await until(() => ui.state.sessionId === source && ui.state.detail === undefined, "snapshot GET did not stay pending");
  await act(async () => { ui.send("snapshot pending"); await ui.upload(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/" + source + "/")).length, 0);
  await ui.releaseSnapshot();
  await until(() => ui.state.detail?.id === source, "snapshot detail did not arrive");
  await act(async () => { ui.send("snapshot ready"); await ui.upload(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/" + source + "/")).length, 0);
});

test("a failed listed snapshot GET still refuses writes and retry", async context => {
  const ui = await mount(context, { failRead: true });
  await ui.select(away);
  await until(() => ui.state.detail?.id === away, "ordinary session did not open");
  ui.holdSnapshot();
  await ui.tap(source);
  await ui.releaseSnapshot();
  await until(() => ui.state.sessionId === source && !ui.state.loadingSession, "failed snapshot GET did not settle");
  await act(async () => { ui.send("snapshot failed"); await ui.upload(); await tick(); });
  await ui.select(source);
  await act(async () => { ui.send("snapshot retry"); await ui.upload(); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/" + source + "/")).length, 0);
  await ui.select(away);
  await until(() => ui.state.detail?.id === away, "ordinary session did not reopen");
  await act(async () => { ui.send("ordinary again"); await tick(); });
  assert.equal(ui.writes.filter(item => item.includes("/api/sessions/" + away + "/messages")).length, 1);
});

test("a confirmed research copy remains writable", async context => {
  const ui = await mount(context);
  await ui.select(copy);
  await until(() => ui.state.detail?.id === copy, "confirmed copy did not open");
  await act(async () => { ui.send("copy write"); await tick(); });
  assert.deepEqual(ui.writes.filter(item => item.includes("/messages")),
    ["POST /api/sessions/" + copy + "/messages"]);
});
