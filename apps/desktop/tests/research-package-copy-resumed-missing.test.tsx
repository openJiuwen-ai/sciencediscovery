// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Distinguish an authoritative missing destination from a failed status
// lookup. Only the destination GET fails, after a restored ready receipt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError } from "../src/api/client.js";
import { setLanguage, TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create, type ReactTestInstance } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const owner = "8cddfbe6-55d7-48e4-8008-f54540ed90c9";
const requestId = "f044af14-a0d0-4b9e-a186-47d0702c327a";
const scope = "a".repeat(64);
const slot = "sd.snapshot-copy.retry.v1:" + owner + ":" + scope;
const operationId = createHash("sha256").update("source:" + requestId).digest("hex");
const route = "/api/sessions/source/research-continuations";
const createdAt = "2026-01-01T00:00:00.000Z";
const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : (node.children ?? []).map(textOf).join("");
}

for (const status of [404, 410, 403, 503, "offline"] as const) {
  test("restored ready destination fails on explicit open: " + status, async context => {
    setLanguage("zh-CN");
    const missing = status === 404 || status === 410;
    const t = TEXT.researchPackage;
    const saved = JSON.stringify({ requestId, expiresAt: Date.now() + 120_000 });
    const data = new Map([[slot, saved]]);
    const storage = {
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
      window: { ...events, sessionStorage: storage },
    };
    const previous = Object.keys(stubs).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const posts: string[] = [], opened: string[] = [], unexpected: string[] = [];
    let statuses = 0, details = 0;
    let signalRead!: () => void;
    const read = new Promise<void>(done => { signalRead = done; });
    let view!: ReturnType<typeof create>;
    context.after(async () => {
      try {
        await act(async () => view?.unmount());
        assert.deepEqual(unexpected, []);
      } finally {
        context.mock.timers.reset();
        for (const [k, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, k, descriptor);
          else Reflect.deleteProperty(globalThis, k);
        }
      }
    });
    for (const [k, value] of Object.entries(stubs)) {
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
    }
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const client = {
      async request(path: string, init?: RequestInit) {
        const method = init?.method ?? "GET";
        if (method === "GET" && path === route + "/" + operationId) {
          statuses++;
          signalRead();
          return { id: operationId, requestId, sourceSessionId: "source", state: "ready",
            entrySessionId: "destination", sessionIds: ["destination"], createdAt };
        }
        if (method === "GET" && path === "/api/sessions/destination") {
          if (++details === 1) {
            if (status === "offline") throw new TypeError("synthetic interruption");
            throw new ApiRequestError("synthetic refusal " + status, status);
          }
          return { id: "destination", projectId: "p", title: "example", messages: [], researchSnapshot: {
            role: "research_copy", state: "ready", operationId, sessionIds: ["destination"], createdAt,
          } };
        }
        if (method === "POST" && path === route) {
          posts.push(JSON.parse(String(init?.body)).requestId);
          // The replacement may already exist. A later click must reuse its id.
          throw new Error("synthetic lost replacement acknowledgement");
        }
        unexpected.push(method + " " + path);
        throw new Error("unexpected request");
      },
    };
    const byRole = (role: string) => view.root.findAll(node => node.props.role === role).map(textOf).join("");
    const button = () => view.root.findAll(node => node.type === "button" && node.props.children === t.continue)[0]!;
    const click = () => act(async () => {
      const control = button();
      assert.equal(control.props.disabled, false, "explicit retry is locked");
      (control.props.onClick as () => void)();
    });
    const waitIdle = () => act(async () => { context.mock.timers.tick(20_000); });
    const currentId = () => JSON.parse(data.get(slot) ?? "{}").requestId;
    await act(async () => {
      view = create(<ResearchPackage client={client as never} projects={[]} copyResumed copyOwner={owner}
        detail={{ id: "source", projectId: "p", title: "source", messages: [], copyRetryScope: scope,
          researchSnapshot: { role: "imported_snapshot", state: "ready", continuationAvailable: true,
            operationId: "import", packageChecksum: "demo", sessionIds: ["source"], createdAt },
        } as never}
        onOpen={target => opened.push(target)} onRefresh={async () => { unexpected.push("refresh"); }} />);
    });
    let timer: ReturnType<typeof realTimeout> | undefined;
    try {
      await act(async () => {
        await Promise.race([read, new Promise<never>((_, reject) => {
          timer = realTimeout(() => reject(new Error("missing status GET on reload")), 5000);
        })]);
      });
    } finally { if (timer !== undefined) realClear(timer); }
    await waitIdle();
    assert.ok(byRole("status").includes(t.copyReady), "a verified ready status must precede the click");
    assert.equal(data.get(slot), saved, "reading status must not change the expiry");
    assert.deepEqual({ statuses, details, posts, opened }, { statuses: 1, details: 0, posts: [], opened: [] });

    await click();
    await waitIdle();
    assert.deepEqual({ statuses, details, posts, opened }, { statuses: 1, details: 1, posts: [], opened: [] });
    assert.equal(button().props.disabled, false);
    assert.equal(byRole("status").includes(t.copyReady), false, "an old ready prompt survived the failed open");
    const alert = byRole("alert");
    assert.ok(alert.trim(), "the failed destination GET needs a visible explanation");
    assert.equal(alert.includes(t.copyMissing), missing, "only a confirmed missing destination can suggest a new copy");
    if (missing) assert.equal(data.has(slot), false);
    else assert.equal(currentId(), requestId);

    await click();
    await waitIdle();
    if (missing) {
      assert.equal(details, 1);
      assert.deepEqual(opened, []);
      assert.equal(posts.length, 1);
      assert.match(posts[0]!, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.notEqual(posts[0], requestId);
      assert.equal(currentId(), posts[0]);
      await click();
      assert.deepEqual(posts, [posts[0], posts[0]], "a lost replacement response must not allocate a third identity");
      assert.deepEqual(opened, []);
    } else {
      assert.equal(details, 2, "retry must read the original target again");
      assert.deepEqual(posts, []);
      assert.deepEqual(opened, ["destination"]);
      assert.equal(currentId(), requestId, "an open request alone is not a confirmed detail");
      assert.equal(byRole("alert"), "");
    }
    assert.equal(statuses, 1);
  });
}
