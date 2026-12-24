// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Real workspace callbacks, synthetic catalog and transport. Remounting here models loss
// of React state, without launching a browser or asserting a cross-login replay contract.
import assert from "node:assert/strict";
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
  ["unopened", "retry from the source after both listing and opening the ready copy failed"],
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
        if (mode !== "unopened" && posts.length === 1) {
          // Accepted and still copying. No visible destination row at retry time.
          throw new Error("synthetic lost response");
        }
        for (const target of operations.values()) catalog.remember(target);
        outage = mode === "unopened" && posts.length === 1;
        return { state: "ready", id: "op-" + destination, sourceSessionId: source,
          entrySessionId: destination, createdAt };
      }
      if (outage && path === "/api/projects") {
        listingFailures++;
        throw new Error("synthetic list failure");
      }
      const listed = catalog.reply(path, method);
      if (listed !== undefined) return listed;
      if (method !== "GET") {
        errors.push(method + " " + path);
        throw new Error("unexpected write");
      }
      const id = /^\/api\/sessions\/([^/]+)$/.exec(path)?.[1];
      if (id) {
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
    if (mode === "unopened") {
      assert.ok(listingFailures > 0);
      assert.equal(detailFailures, 1);
      assert.deepEqual(opened, [first]);
      assert.equal(workspace.state.detail, undefined);
      assert.equal(workspace.state.loadingSession, false);
      await selectSource();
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
    assert.equal(workspace.state.sessionsByProject.p?.some(row => row.id === first), false);
    assert.equal(posts.length, 1, "refresh or remount must not submit automatically");
    await click();
    assert.deepEqual(errors, []);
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
