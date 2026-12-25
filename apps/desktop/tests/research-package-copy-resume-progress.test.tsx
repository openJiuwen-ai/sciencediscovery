// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Reload recovery is passive. Neither a ready copy nor an ambiguous failure
// is permission to navigate, mutate, refresh the list, or consume the retry id.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { setLanguage, TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create, type ReactTestInstance } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const owner = "8cddfbe6-55d7-48e4-8008-f54540ed90c9";
const requestId = "f044af14-a0d0-4b9e-a186-47d0702c327a";
const other = "f035695d-b576-428d-a7e5-3494c400c5a4";
const scope = "a".repeat(64);
const slot = "sd.snapshot-copy.retry.v1:" + owner + ":" + scope;
const id = createHash("sha256").update("source:" + requestId).digest("hex");
const route = "/api/sessions/source/research-continuations/" + id;
const createdAt = "2026-01-01T00:00:00.000Z";
const base = { sourceSessionId: "source", requestId, id, createdAt };
const ready = { ...base, state: "ready", entrySessionId: "copy", sessionIds: ["copy"] };
const success = /副本.{0,8}(就绪|已创建|已完成)|复制已完成/;
const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : (node.children ?? []).map(textOf).join("");
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(done => { release = done; });
  return { promise, release };
}

const modes = ["progress", "source", "owner", "scope", "not-resumed", "expired", "invalid", "corrupt",
  "wrong-source", "wrong-operation", "wrong-request", "wrong-message", "fault"] as const;
for (const mode of modes) {
  test("same-tab snapshot progress after reload: " + mode, async context => {
    setLanguage("zh-CN");
    const skip = ["not-resumed", "expired", "invalid", "corrupt"].includes(mode);
    const switching = ["source", "owner", "scope"].includes(mode);
    const data = new Map<string, string>();
    data.set(slot, mode === "corrupt" ? "{" : JSON.stringify({
      requestId: mode === "invalid" ? "not-an-id" : requestId,
      expiresAt: Date.now() + (mode === "expired" ? -1 : 60_000),
    }));
    const sessionStorage = {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, value: string) => { data.set(k, value); },
      removeItem: (k: string) => { data.delete(k); },
    };
    const events = { addEventListener() {}, removeEventListener() {} };
    const stubs = {
      IS_REACT_ACT_ENVIRONMENT: true,
      document: { ...events, visibilityState: "visible", activeElement: null, querySelector: () => null, querySelectorAll: () => [] },
      window: { ...events, sessionStorage, setTimeout: (...args: [() => void, number]) => setTimeout(...args),
        clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle) },
    };
    const old = Object.keys(stubs).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const first = gate(), held = gate();
    const reads: Array<AbortSignal | null | undefined> = [];
    const unexpected: string[] = [];
    const digests: Promise<ArrayBuffer>[] = [];
    let view!: ReturnType<typeof create>;
    context.after(async () => {
      try {
        await act(async () => { view?.unmount(); held.release(); await Promise.allSettled(digests); });
        assert.deepEqual(unexpected, [], "passive tracking issued an unrelated request or side effect");
      } finally {
        context.mock.timers.reset();
        for (const [k, descriptor] of old) {
          if (descriptor) Object.defineProperty(globalThis, k, descriptor);
          else Reflect.deleteProperty(globalThis, k);
        }
      }
    });
    for (const [k, value] of Object.entries(stubs)) {
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
    }
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const hash = crypto.subtle.digest.bind(crypto.subtle);
    context.mock.method(crypto.subtle, "digest", (name: AlgorithmIdentifier, bytes: BufferSource) => {
      const pending = hash(name, bytes);
      digests.push(pending);
      return pending;
    });
    const client = {
      async request(path: string, init?: RequestInit) {
        const method = init?.method ?? "GET";
        if (method !== "GET" || path !== route || skip) {
          unexpected.push(method + " " + path);
          throw new Error("unexpected request");
        }
        reads.push(init?.signal);
        first.release();
        if (switching) await held.promise; // Deliberately return even after cancellation.
        if (mode === "progress" && reads.length === 1) return { ...base, state: "copying" };
        if (mode === "wrong-source") return { ...ready, sourceSessionId: "foreign" };
        if (mode === "wrong-operation") return { ...ready, id: "0".repeat(64) };
        if (mode === "wrong-request") return { ...ready, requestId: other };
        if (mode === "wrong-message") return { ...ready, sourceMessageId: "branch" };
        if (mode === "fault") throw new Error("synthetic interruption");
        return ready;
      },
    };
    function panel(switched = false) {
      const session = switched && mode === "source" ? "other" : "source";
      return <ResearchPackage client={client as never} projects={[]} copyResumed={mode !== "not-resumed"}
        copyOwner={switched && mode === "owner" ? other : owner}
        detail={{ id: session, projectId: "p", title: session, messages: [],
          copyRetryScope: switched && mode !== "owner" ? "b".repeat(64) : scope,
          researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true,
            sessionIds: [session], operationId: "import-" + session, packageChecksum: "demo", createdAt },
        } as never}
        onOpen={target => unexpected.push("open " + target)} onRefresh={async () => { unexpected.push("refresh"); }} />;
    }
    const statuses = () => view.root.findAll(node => node.props.role === "status").map(textOf).join(" ");
    const advance = async (ms: number) => {
      await act(async () => { context.mock.timers.tick(ms); await Promise.allSettled(digests); });
      await act(async () => { await Promise.allSettled(digests); });
    };
    await act(async () => { view = create(panel()); });
    await advance(0);
    if (skip) {
      await advance(60_000);
      assert.equal(reads.length, 0);
      assert.doesNotMatch(textOf(view.root), success);
      assert.deepEqual(unexpected, []);
      return;
    }
    if (!reads.length) await advance(1000);
    assert.deepEqual(unexpected, []);
    let timer: ReturnType<typeof realTimeout> | undefined;
    try {
      await act(async () => {
        await Promise.race([first.promise, new Promise<never>((_, reject) => {
          timer = realTimeout(() => reject(new Error("no progress GET for the restored operation")), 2500);
        })]);
      });
    } finally { if (timer !== undefined) realClear(timer); }
    assert.equal(reads.length, 1, "the first operation read must actually run");
    if (mode === "progress") {
      assert.ok(statuses().includes(TEXT.researchPackage.copying) || /正在复制|复制中/.test(statuses()), statuses());
      assert.doesNotMatch(statuses(), success);
      for (let tick = 0; tick < 15 && reads.length === 1; tick++) await advance(1000);
      assert.equal(reads.length, 2);
      assert.match(statuses(), success);
      await advance(60_000);
      assert.equal(reads.length, 2, "ready must stop polling");
      assert.doesNotMatch(statuses(), success, "never advertise a retry after its expiry");
    } else {
      if (switching) {
        await act(async () => { view.update(panel(true)); });
        assert.equal(reads[0]?.aborted, true, "switch did not abort the in-flight progress read");
        await act(async () => { held.release(); });
      }
      assert.doesNotMatch(textOf(view.root), success);
      for (let tick = 0; tick < 6; tick++) await advance(5000);
      if (switching) assert.equal(reads.length, 1, "an obsolete task kept polling");
      assert.doesNotMatch(textOf(view.root), success);
    }
    assert.deepEqual(unexpected, []);
    assert.equal(JSON.parse(data.get(slot) ?? "{}").requestId, requestId, "tracking consumed the user's retry id");
  });
}
