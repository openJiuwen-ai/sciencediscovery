// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Simulate a reload using only a prior opaque retry id. No transport or real storage.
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
const original = "f044af14-a0d0-4b9e-a186-47d0702c327a";
const other = "f035695d-b576-428d-a7e5-3494c400c5a4";
const key = "sd.snapshot-copy.retry.v1:" + owner + ":" + scope;
const operation = (id: string, request: string) => createHash("sha256").update(id + ":" + request).digest("hex");

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(done => { release = done; });
  return { promise, release };
}

async function waitFor(event: Promise<void>, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([event, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 5000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

for (const mode of ["match", "different-source", "different-id", "different-project", "not-ready", "no-open",
  "generation-reset", "unavailable", "double", "switch", "owner", "replaced"] as const) {
  test("opening a copy before retry after a reload: " + mode, async context => {
    const data = new Map<string, string>();
    const record = (requestId: string) => JSON.stringify({ requestId, expiresAt: Date.now() + 60_000 });
    data.set(key, record(original));
    const storage = {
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
      window: { ...events, setTimeout, clearTimeout, sessionStorage: storage },
    };
    const previous = Object.keys(stubs).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const posts: string[] = [], unexpected: string[] = [];
    const pause = gate(), finished = gate(), submitted = gate();
    const held = mode === "double" || mode === "switch" || mode === "owner" || mode === "replaced";
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    let checks = 0, generation = 1;
    let view!: ReturnType<typeof create>;
    context.after(async () => {
      try { await act(async () => { view?.unmount(); pause.release(); }); }
      finally {
        for (const [k, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, k, descriptor);
          else Reflect.deleteProperty(globalThis, k);
        }
      }
    });
    for (const [k, value] of Object.entries(stubs)) {
      Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }
    context.mock.method(crypto.subtle, "digest", async (algorithm: AlgorithmIdentifier, input: BufferSource) => {
      checks++;
      try {
        if (held) await pause.promise;
        if (mode === "unavailable") throw new Error("synthetic digest failure");
        return await realDigest(algorithm, input);
      } finally { finished.release(); }
    });
    const client = {
      async request(path: string, init?: RequestInit) {
        if (init?.method === "POST" && path === "/api/sessions/source/research-continuations") {
          posts.push(JSON.parse(String(init.body)).requestId);
          submitted.release();
        } else unexpected.push(path);
        throw new Error("synthetic lost response");
      },
    };
    const openedOperation = operation(mode === "different-source" ? "elsewhere" : "source",
      mode === "different-id" ? other : original);
    function panel(id: string, account = owner) {
      const source = id === "source";
      const detail = {
        id, title: id, projectId: !source && mode === "different-project" ? "q" : "p", messages: [],
        copyRetryScope: source ? scope : undefined,
        researchSnapshot: {
          role: source ? "imported_snapshot" : "research_copy", continuationAvailable: source,
          operationId: source ? "import" : openedOperation, packageChecksum: "demo",
          state: !source && mode === "not-ready" ? "copying" : "ready", sessionIds: [id],
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      };
      return <ResearchPackage client={client as never} projects={[]} copyOwner={account} copyGeneration={generation}
        detail={detail as never} onRefresh={async () => { unexpected.push("refresh"); }}
        onOpen={target => unexpected.push("opened " + target)} />;
    }
    const show = (id: string, account = owner) => act(async () => { view.update(panel(id, account)); });
    const control = () => view.root.findAll(node =>
      node.type === "button" && node.props.children === TEXT.researchPackage.continue)[0]!;
    await act(async () => { view = create(panel(mode === "no-open" ? "source" : "destination")); });
    if (mode === "generation-reset") generation++;
    await show("source");
    assert.equal(checks, 0, "navigation must not start verification");
    assert.deepEqual(posts, []);
    assert.equal(JSON.parse(data.get(key)!).requestId, original);
    const click = control().props.onClick as () => void;
    await act(async () => {
      click();
      if (mode === "double") click();
      if (!held) await waitFor(submitted.promise, "explicit retry never submitted");
    });
    if (held) {
      assert.equal(checks, 1);
      assert.equal(control().props.disabled, true);
      assert.deepEqual(posts, [], "submission preceded verification");
      if (mode === "switch") {
        await show("destination");
        await show("source");
      }
      if (mode === "owner") await show("source", other);
      if (mode === "replaced") data.set(key, record(other));
      await act(async () => {
        pause.release();
        await waitFor(finished.promise, "digest never settled");
        if (mode === "double") await waitFor(submitted.promise, "pending double click never submitted");
      });
    }
    assert.deepEqual(unexpected, []);
    assert.equal(control().props.disabled, false);
    if (mode === "switch" || mode === "owner" || mode === "replaced") {
      assert.deepEqual(posts, [], "stale click submitted");
      assert.equal(JSON.parse(data.get(key)!).requestId, mode === "replaced" ? other : original);
    } else {
      assert.equal(posts.length, 1);
      assert.equal(posts[0] !== original, mode === "match" || mode === "double");
      assert.equal(JSON.parse(data.get(key)!).requestId, posts[0]);
    }
  });
}
