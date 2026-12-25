// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Real workspace callbacks, synthetic catalog and transport. Remounting here models loss
// of React state, without launching a browser or asserting a cross-login replay contract.
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const source = "snapshot-A";
const first = "copy-1";
const createdAt = "2026-01-01T00:00:00.000Z";

function browserStubs() {
  function storage() {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    };
  }
  const localStorage = storage(), sessionStorage = storage();
  const events = { addEventListener() {}, removeEventListener() {} };
  const values = {
    IS_REACT_ACT_ENVIRONMENT: true, localStorage, sessionStorage,
    window: { ...events, localStorage, sessionStorage, setTimeout, clearTimeout, setInterval, clearInterval },
    document: { ...events, visibilityState: "hidden", documentElement: {}, activeElement: null,
      querySelector: () => null, querySelectorAll: () => [] },
    fetch: async () => { throw new Error("No network in this fixture"); },
  };
  const saved = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

async function settle(change: () => void | Promise<void>) {
  await act(async () => { await change(); await new Promise<void>(done => setImmediate(done)); });
}

const scenarios = [
  ["unopened", "a failed refresh must keep the source selected and retry the same request"],
  ["deleted", "a missing row with a transport error preserves the operation"],
  ["404", "only a fresh click replaces the request after the destination reports 404"],
  ["410", "only a fresh click replaces the request after the destination reports 410"],
  ["403", "a destination permission failure preserves the operation"],
  ["503", "a destination read failure preserves the operation"],
  ["conflict", "a successful detail cannot overrule a list missing the entry"],
  ["reused", "a new import at the same id is not the destination"],
  ["moved", "the destination must still belong to the original project"],
  ["foreign", "a different operation cannot claim the same entry"],
  ["archived", "a hidden archived copy is not automatically opened"],
  ["ordinary", "an ordinary session at the same id is not a copy"],
  ["list", "control: a list refresh after a lost acknowledgement retains the request"],
  ["remount", "same-login remount and explicit retry recover the copy after a lost acknowledgement"],
] as const;

for (const [mode, label] of scenarios) {
  test(label, async context => {
    const restore = browserStubs();
    const catalog = workspaceCatalog([source]);
    const operations = new Map<string, string>();
    const posts: string[] = [], opened: string[] = [], errors: string[] = [];
    let listingFailures = 0, detailFailures = 0;
    let outage = false;
    const confirmedGone = mode === "404" || mode === "410";
    const detailFault = confirmedGone || mode === "403" || mode === "503";
    let view!: ReactTestRenderer;
    let workspace!: ReturnType<typeof useWorkspace>;
    const rejectAuth = () => { errors.push("unexpected auth failure"); };
    context.after(async () => {
      try { await settle(() => view?.unmount()); } finally { restore(); }
    });

    async function request(path: string, init?: RequestInit) {
      const method = init?.method ?? "GET";
      if (method === "POST" && path === "/api/sessions/" + source + "/research-continuations") {
        const id = JSON.parse(String(init?.body)).requestId as string;
        if (!id) throw new Error("missing request id");
        posts.push(id);
        if (!operations.has(id)) operations.set(id, "copy-" + (operations.size + 1));
        const destination = operations.get(id)!;
        if ((mode === "list" || mode === "remount") && posts.length === 1) {
          // Accepted and still copying. No visible destination row at retry time.
          throw new Error("synthetic lost response");
        }
        const row = catalog.remember(destination);
        row.projectId = "p";
        delete row.archivedAt;
        row.researchSnapshot = {
          role: "research_copy", operationId: "op-" + destination, state: "ready",
          sessionIds: [destination], packageChecksum: "demo", createdAt,
        };
        if (posts.length === 1) {
          if (mode === "deleted" || confirmedGone) catalog.sessions.delete(destination);
          if (mode === "reused") row.researchSnapshot.role = "imported_snapshot";
          if (mode === "moved") row.projectId = "other";
          if (mode === "foreign") row.researchSnapshot.operationId = "another-operation";
          if (mode === "archived") row.archivedAt = createdAt;
          if (mode === "ordinary") delete row.researchSnapshot;
        }
        outage = mode === "unopened" && posts.length === 1;
        return { state: "ready", id: "op-" + destination, sourceSessionId: source,
          entrySessionId: destination, createdAt };
      }
      if (outage && path === "/api/projects") {
        listingFailures++;
        throw new Error("synthetic list failure");
      }
      if (path === "/api/projects/p/sessions?state=all" && posts.length === 1 && (detailFault || mode === "conflict")) {
        return [catalog.remember(source)];
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      if (method !== "GET") {
        errors.push(method + " " + path);
        throw new Error("unexpected write");
      }
      const id = /^\/api\/sessions\/([^/]+)$/.exec(path)?.[1];
      if (id) {
        if (detailFault && id === first && posts.length === 1) {
          detailFailures++;
          throw new ApiRequestError("synthetic destination error", Number(mode));
        }
        if (outage && id === first) {
          detailFailures++;
          throw new Error("synthetic target failure");
        }
        if (!catalog.sessions.has(id)) throw new Error("unknown session");
        return { ...catalog.remember(id), messages: [], copyRetryScope: id === source ? "a".repeat(64) : undefined, researchSnapshot: {
          role: id === source ? "imported_snapshot" : "research_copy", operationId: "op-" + id,
          state: "ready", sessionIds: [id], createdAt, packageChecksum: "demo", continuationAvailable: id === source,
        } };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return [];
    }
    function Parent({ client }: { client: ApiClient }) {
      workspace = useWorkspace(client, rejectAuth);
      const { state, actions } = workspace;
      return <ResearchPackage client={client} projects={state.projects} detail={state.detail}
        copyOwner="0ccc806f-c85b-412b-bcd8-c3187f0871f8"
        onOpen={id => { opened.push(id); void actions.openSession(id); }} onRefresh={actions.refreshSessions} />;
    }
    const selectSource = () => settle(() => workspace.actions.openSession(source, "p"));
    async function mount() {
      const client = { token: "", request } as unknown as ApiClient;
      await settle(() => { view = create(<Parent client={client} />); });
      await selectSource();
    }
    async function click() {
      const button = view.root.findAll(node => node.type === "button" &&
        String(node.props.children) === TEXT.researchPackage.continue)[0];
      assert.ok(button && !button.props.disabled, "source action not available");
      await settle(() => { (button.props.onClick as () => void)(); });
    }

    await mount();
    await click();
    assert.equal(posts.length, 1);
    assert.equal(operations.get(posts[0]!), first);
    if (mode !== "list" && mode !== "remount") {
      if (mode === "unopened") assert.ok(listingFailures > 0);
      assert.deepEqual(opened, [], "an unverified destination must not replace the source");
      assert.equal(detailFailures, mode === "unopened" || detailFault ? 1 : 0);
      assert.equal(workspace.state.detail?.id, source);
      assert.equal(workspace.state.loadingSession, false);
      outage = false;
    } else {
      assert.deepEqual(opened, []);
      if (mode === "remount") {
        await settle(() => view.unmount());
        await mount();
        assert.deepEqual(opened, [], "a reload must not jump to the destination");
      } else await settle(() => workspace.actions.refreshSessions());
    }
    assert.equal(workspace.state.detail?.id, source);
    assert.ok(workspace.state.sessionsByProject.p?.some(row => row.id === source));
    if (mode === "list" || mode === "remount" || mode === "deleted" || mode === "unopened" || mode === "archived") {
      assert.equal(workspace.state.sessionsByProject.p?.some(row => row.id === first), false);
    }
    assert.equal(posts.length, 1, "refresh or remount must not submit automatically");
    await click();
    assert.deepEqual(errors, []);
    if (confirmedGone) {
      assert.equal(new Set(posts).size, 2);
      assert.equal(operations.size, 2);
      assert.deepEqual(opened, ["copy-2"]);
      assert.equal(workspace.state.detail?.id, "copy-2");
      return;
    }
    assert.deepEqual({ requests: new Set(posts).size, copies: operations.size, detail: workspace.state.detail?.id },
      { requests: 1, copies: 1, detail: first }, "retry must recover the unopened copy");
    if (mode === "remount") {
      assert.deepEqual(posts, [posts[0], posts[0]], "identity was not restored");
      await settle(() => view.unmount());
      await mount();
      await click();
      assert.notEqual(posts[2], posts[0], "the verified open did not retire the saved identity");
      assert.equal(workspace.state.detail?.id, "copy-2");
    }
  });
}

for (const fault of [404, 410, 403, 503, "missing-project", "other-project", "fresh-404"] as const) {
  test("an unopened copy stays bound to its attempt on a later detail read: " + fault, async context => {
    const reset = browserStubs();
    const catalog = workspaceCatalog([source, "away"]);
    const requests = new Map<string, string>();
    const posts: string[] = [], opened: string[] = [];
    let accept!: () => void, complete!: () => void;
    const response = new Promise<void>(resolve => { accept = resolve; });
    const check = new Promise<void>(resolve => { complete = resolve; });
    let reads = 0;
    let ui!: ReactTestRenderer, workspace!: ReturnType<typeof useWorkspace>;
    context.after(async () => {
      accept(); complete();
      try { await settle(() => ui?.unmount()); } finally { reset(); }
    });
    async function request(path: string, init?: RequestInit) {
      const method = init?.method ?? "GET";
      if (method === "POST" && path === "/api/sessions/" + source + "/research-continuations") {
        const key = JSON.parse(String(init?.body)).requestId as string;
        posts.push(key);
        if (!requests.has(key)) requests.set(key, "copy-" + (requests.size + 1));
        const entry = requests.get(key)!;
        const row = catalog.remember(entry);
        row.researchSnapshot = { role: "research_copy", state: "ready", operationId: "op-" + entry,
          createdAt, packageChecksum: "fixture", sessionIds: [entry] };
        if (posts.length === 1) await response;
        return { id: "op-" + entry, state: "ready", sourceSessionId: source, entrySessionId: entry, createdAt };
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      const id = /^\/api\/sessions\/([^/]+)$/.exec(path)?.[1];
      if (method === "GET" && id) {
        const row = catalog.remember(id);
        if (id === first && ++reads === 1) {
          await check;
          if (typeof fault === "number" || fault === "fresh-404") {
            if (fault === "fresh-404") catalog.sessions.delete(first);
            throw new ApiRequestError("synthetic target detail", typeof fault === "number" ? fault : 404);
          }
          return { ...row, projectId: fault === "missing-project" ? undefined : "another", messages: [] };
        }
        if (id === source) return { ...row, messages: [], copyRetryScope: "a".repeat(64),
          researchSnapshot: { role: "imported_snapshot", state: "ready", operationId: "op-source",
            createdAt, packageChecksum: "fixture", sessionIds: [source], continuationAvailable: true } };
        return { ...row, messages: [] };
      }
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      if (method !== "GET") throw new Error("unexpected write");
      return [];
    }
    const client = { token: "", request } as unknown as ApiClient;
    const auth = () => assert.fail("unexpected auth");
    function Parent() {
      workspace = useWorkspace(client, auth);
      const { actions, state } = workspace;
      return <ResearchPackage client={client} projects={state.projects} detail={state.detail}
        copyOwner="0ccc806f-c85b-412b-bcd8-c3187f0871f8" onRefresh={actions.refreshSessions}
        onOpen={key => { opened.push(key); void actions.openSession(key); }} />;
    }
    const select = (id: string) => settle(() => workspace.actions.openSession(id, "p"));
    const click = async () => {
      const button = ui.root.findAll(n => n.type === "button" && n.props.children === TEXT.researchPackage.continue)[0];
      assert.ok(button && !button.props.disabled, "expected enabled action");
      await settle(() => { (button.props.onClick as () => void)(); (button.props.onClick as () => void)(); });
    };
    await settle(() => { ui = create(<Parent />); });
    await select(source);
    await click();
    assert.equal(posts.length, 1);
    await select("away");
    await settle(accept);
    await select(source);
    assert.deepEqual(opened, []);
    await click();
    assert.equal(reads, 1);
    assert.equal(posts.length, 1);
    if (typeof fault === "number") {
      await select("away");
      await select(source);
    }
    await settle(complete);
    assert.deepEqual(opened, [], "a stale or unverified detail must not open a session");
    assert.equal(workspace.state.detail?.id, source);
    await click();
    const gone = fault === "fresh-404";
    assert.deepEqual({ opens: opened, posts: posts.length, copies: requests.size },
      { opens: [gone ? "copy-2" : first], posts: gone ? 2 : 1, copies: gone ? 2 : 1 });
  });
}
