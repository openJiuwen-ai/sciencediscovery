// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// The mock commits a destination before resolving its first POST. The parent
// can show that detail through the sidebar even while the response is held.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const owner = "8cddfbe6-55d7-48e4-8008-f54540ed90c9";
const scope = "a".repeat(64);
const createdAt = "2026-01-01T00:00:00.000Z";
const operation = (request: string) => createHash("sha256").update("source:" + request).digest("hex");

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(done => { release = done; });
  return { promise, release };
}

const cases = [
  ["ready", "exact"], ["lost", "exact"], ["ready", "other"], ["lost", "other"],
  ["ready", "sibling"], ["ready", "other-project"], ["lost", "sibling"], ["lost", "group-entry"],
] as const;

for (const [response, opened] of cases) {
  test("manual " + opened + " open before the initial POST finishes: " + response, async context => {
    const data = new Map<string, string>();
    const sessionStorage = {
      get length() { return data.size; },
      key: (index: number) => [...data.keys()][index] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, value: string) => { data.set(k, value); },
      removeItem: (k: string) => { data.delete(k); },
    };
    const events = { addEventListener() {}, removeEventListener() {} };
    const stubs = {
      IS_REACT_ACT_ENVIRONMENT: true,
      document: { ...events, activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
      window: { ...events, setTimeout, clearTimeout, sessionStorage },
    };
    const previous = Object.keys(stubs).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const posts: string[] = [], navigations: string[] = [], unexpected: string[] = [];
    const held = gate(), navigated = gate();
    let view!: ReturnType<typeof create>;
    context.after(async () => {
      try { await act(async () => { view?.unmount(); held.release(); }); }
      finally {
        for (const [k, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, k, descriptor);
          else Reflect.deleteProperty(globalThis, k);
        }
      }
    });
    for (const [k, value] of Object.entries(stubs)) {
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
    }
    const detail = (id: string, manual = false) => ({
      id, title: id, projectId: manual && opened === "other-project" ? "q" : "p", messages: [],
      copyRetryScope: id === "source" ? scope : undefined,
      researchSnapshot: {
        role: id === "source" ? "imported_snapshot" : "research_copy", continuationAvailable: id === "source",
        operationId: id === "source" ? "import" : operation(manual && opened === "other" ? "foreign" : posts[0]!),
        state: "ready", sessionIds: manual && (opened === "sibling" || opened === "group-entry") ? ["first", "sibling"] : [id], packageChecksum: "demo", createdAt,
      },
    });
    let receipts = 0;
    const client = {
      async request(path: string, init?: RequestInit) {
        if (init?.method === "POST" && path === "/api/sessions/source/research-continuations") {
          const requestId = JSON.parse(String(init.body)).requestId as string;
          posts.push(requestId);
          if (posts.length === 1) {
            await held.promise;
            if (response === "lost") throw new Error("acknowledgement lost after commit");
          }
          return { state: "ready", id: operation(requestId), sourceSessionId: "source",
            entrySessionId: requestId === posts[0] ? "first" : "second", createdAt };
        }
        if ((init?.method ?? "GET") === "GET" && path === "/api/sessions/first") return detail("first");
        if ((init?.method ?? "GET") === "GET" && path === "/api/sessions/source/research-continuations/" + operation(posts[0]!)) {
          receipts++;
          return { state: "ready", id: operation(posts[0]!), sourceSessionId: "source", entrySessionId: "first", createdAt };
        }
        unexpected.push(path);
        throw new Error("unexpected request");
      },
    };
    const panel = (id: string) => <ResearchPackage client={client as never} projects={[]} copyOwner={owner}
      detail={detail(id, id !== "source") as never} onRefresh={async () => {}}
      onOpen={target => { navigations.push(target); navigated.release(); }} />;
    const button = () => view.root.findAll(node =>
      node.type === "button" && node.props.children === TEXT.researchPackage.continue)[0]!;
    const click = () => { (button().props.onClick as () => void)(); };
    await act(async () => { view = create(panel("source")); });
    await act(async () => { click(); });
    assert.equal(posts.length, 1);
    assert.equal(button().props.disabled, true);
    await act(async () => { view.update(panel(opened === "sibling" || opened === "other" ? opened : "first")); });
    await act(async () => { view.update(panel("source")); });
    await act(async () => { held.release(); });
    assert.deepEqual(navigations, [], "a late receipt must not open a destination");
    assert.equal(button().props.disabled, false);
    assert.equal(posts.length, 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await act(async () => {
        click();
        await Promise.race([navigated.promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("explicit continue did not settle")), 5000);
        })]);
      });
    } finally { if (timer !== undefined) clearTimeout(timer); }
    assert.deepEqual(unexpected, []);
    assert.equal(receipts, response === "lost" && (opened === "sibling" || opened === "group-entry") ? 1 : 0);
    assert.deepEqual({ distinct: new Set(posts).size, navigations },
      opened === "exact" || opened === "group-entry" ? { distinct: 2, navigations: ["second"] } : { distinct: 1, navigations: ["first"] });
  });
}
