// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * After a list timeout, retrying the POST must not erase the verified destination.
 * No real transport, desktop shell, settings, or user data.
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
const tick = () => new Promise<void>(done => setImmediate(done));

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

const scenarios = [
  ["during", "opening the verified copy while its same-id replay is pending survives a late POST failure"],
  ["after", "opening the verified copy after the same-id replay failed retires the old request"],
  ["mismatch", "a different operation at the same destination cannot retire the pending replay"],
  ["listed", "listing the destination alone cannot retire the failed replay"],
] as const;

async function mount(context: TestContext, mode: typeof scenarios[number][0]) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restore = browserStubs();
  const catalog = workspaceCatalog([source]);
  const refresh = gate(), replay = gate();
  let retryFailed = false;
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
        replay.release();
        await tick();
      });
      assert.deepEqual(errors, []);
    } finally { restore(); context.mock.timers.reset(); }
  });

  const client = {
    token: "",
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (path === "/api/sessions/" + source + "/research-continuations" && method === "POST") {
        const requestId = JSON.parse(String(init?.body)).requestId as string;
        if (!requestId) throw new Error("Missing request id");
        posts.push(requestId);
        if (posts.length === 2) {
          if (mode === "during" || mode === "mismatch") await replay.promise;
          retryFailed = true;
          throw new Error("Synthetic replay acknowledgement lost");
        }
        const previous = operationIds.get(requestId);
        const destination = previous ?? "copy-" + (operationIds.size + 1);
        operationIds.set(requestId, destination);
        const op = { id: "operation-" + destination, sourceSessionId: source, createdAt: timestamp };
        return previous ? { ...op, state: "ready", entrySessionId: previous } : { ...op, state: "copying" };
      }
      const poll = /^\/api\/sessions\/snapshot-A\/research-continuations\/operation-(copy-\d+)$/.exec(path);
      if (method === "GET" && poll) {
        const destination = poll[1]!;
        assert.ok([...operationIds.values()].includes(destination));
        catalog.remember(destination).researchSnapshot = {
          role: "research_copy", operationId: "operation-" + destination, state: "ready",
          sessionIds: [destination], packageChecksum: "fixture", createdAt: timestamp,
        };
        return { state: "ready", id: "operation-" + destination, sourceSessionId: source,
          entrySessionId: destination, sessionIds: [destination], createdAt: timestamp };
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
        return { ...catalog.remember(id), messages: [], researchSnapshot: {
          role: id === source ? "imported_snapshot" : "research_copy",
          operationId: mode === "mismatch" && id === first && posts.length === 2 ? "foreign-operation" : "operation-" + id,
          sessionIds: [id], createdAt: timestamp,
          state: "ready", packageChecksum: "fixture", continuationAvailable: id === source,
        } };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return []; // No runs, files, artifacts, review tasks or models.
    },
  } as unknown as ApiClient;

  function Parent() {
    handle = useWorkspace(client, rejectAuth);
    const { state, actions } = handle;
    return <ResearchPackage client={client} request={undefined} projects={state.projects} detail={state.detail}
      onOpen={(id) => { opened.push(id); void actions.openSession(id); }}
      onRefresh={actions.refreshSessions} />;
  }
  function button() {
    return renderer.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.researchPackage.continue)[0];
  }
  const select = (id: string) => settle(() => handle.actions.openSession(id, "p"));
  const listed = (id: string) => handle.state.sessionsByProject["p"]?.some(session => session.id === id) === true;
  const click = async () => {
    const control = button();
    assert.ok(control && !control.props.disabled, "source action must be enabled");
    await settle(() => { (control.props.onClick as () => void)(); });
    await settle(() => { context.mock.timers.tick(1000); }); // First status poll for a newly created operation.
  };
  await settle(() => { renderer = create(<Parent />); });
  await select(source);
  await until(() => listed(source) && !!button(), "initial source list is missing");
  await click();
  await until(() => refreshing, "ready receipt did not reach the real workspace refresh");
  assert.equal(button()?.props.disabled, true);
  assert.equal(listed(first), false);
  await settle(() => { context.mock.timers.tick(60_000); });
  assert.equal(button()?.props.disabled, false, "the refresh deadline must have expired");
  await settle(refresh.release);
  await until(() => listed(first), "the delayed list did not expose the original destination");
  assert.deepEqual(opened, [], "the expired refresh must not navigate");
  assert.equal(posts.length, 1);
  assert.equal(operationIds.get(posts[0]!), first);
  await click();
  assert.deepEqual(posts, [posts[0], posts[0]], "the second POST must replay the original request id");
  return { select, click, posts, reads, opened, operationIds, detail: () => handle.state.detail,
    retryFailed: () => retryFailed, releaseRetry: () => settle(replay.release) };
}

for (const [mode, label] of scenarios) {
  test(label, async context => {
    const ui = await mount(context, mode);
    const held = mode === "during" || mode === "mismatch";
    const adopted = mode === "during" || mode === "after";
    assert.equal(ui.retryFailed(), !held, "the simulated POST failure occurred out of order");
    if (mode !== "listed") {
      await ui.select(first);
      assert.equal(ui.detail()?.id, first);
      const snapshot = ui.detail()?.researchSnapshot;
      assert.equal(snapshot?.role, "research_copy");
      assert.equal(snapshot?.state, "ready");
      assert.equal(snapshot?.operationId, mode === "mismatch" ? "foreign-operation" : "operation-" + first);
      await ui.select(source);
    }
    assert.equal(ui.reads.includes(first), mode !== "listed");
    assert.equal(ui.detail()?.id, source);
    if (held) {
      assert.equal(ui.retryFailed(), false, "the old POST should still be held after returning to the source");
      await ui.releaseRetry();
    }
    assert.ok(ui.retryFailed());
    assert.deepEqual(ui.opened, [], "the failed replay must not navigate");
    await ui.click();
    assert.equal(ui.posts.length, 3);
    if (adopted) assert.notEqual(ui.posts[2], ui.posts[0], "the user already opened the first operation's exact destination");
    else assert.equal(ui.posts[2], ui.posts[0], "an unconfirmed operation needs the original retry id");
    const expected = adopted ? "copy-2" : first;
    await until(() => ui.detail()?.id === expected && ui.detail()?.researchSnapshot?.operationId === "operation-" + expected,
      "the explicit continue action did not open the expected verified copy");
    assert.deepEqual(ui.opened, [expected]);
    assert.equal(ui.operationIds.size, adopted ? 2 : 1);
  });
}
