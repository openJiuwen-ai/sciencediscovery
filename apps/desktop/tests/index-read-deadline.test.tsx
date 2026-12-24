// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { CaseIndexStatus } from "../src/views/CaseIndexStatus.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
const path = "/api/sessions/task/research-cases/index";
const state = (pending: number) => ({
  scopeId: "project:example", counts: { pending, ready: pending ? 0 : 7, building: 0, failed: 0 }, entries: [],
});

function fixture() {
  let view!: ReactTestRenderer;
  const calls: string[] = [];
  const reads: Array<AbortSignal | undefined> = [];
  const writes: Array<AbortSignal | undefined> = [];
  const blocked = Promise.withResolvers<ReturnType<typeof state>>();
  const write = Promise.withResolvers<{ ready: number; failed: number }>();
  let holdNext = false;
  let pending = 0;
  const client = {
    async request(url: string, init: RequestInit = {}) {
      const method = init.method ?? "GET";
      calls.push(method + " " + url);
      if (method === "POST") {
        writes.push(init.signal ?? undefined);
        return write.promise;
      }
      reads.push(init.signal ?? undefined);
      // Deliberately ignore abort: the UI must retire the read independently.
      if (holdNext) {
        holdNext = false;
        return blocked.promise;
      }
      return state(pending);
    },
  } as unknown as ApiClient;
  return {
    reads, writes, blocked, write,
    hold: () => { holdNext = true; },
    pending: (n: number) => { pending = n; },
    expect: (...methods: string[]) => assert.deepEqual(calls, methods.map(method =>
      method + " " + path + (method === "POST" ? "/retry" : ""))),
    mount: () => act(async () => { view = create(<CaseIndexStatus client={client} sessionId="task" />); }),
    button: () => view.root.findByProps({ className: "case-index-retry" }),
    shows: (label: string) => assert.ok(JSON.stringify(view.toJSON()).includes(label), label),
    close: () => act(async () => { view?.unmount(); }),
  };
}

test("a hung index GET expires at 15s and recovers once after the usual 4s delay", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const advance = (ms: number) => act(async () => { context.mock.timers.tick(ms); });
  const ui = fixture();
  try {
    ui.hold();
    await ui.mount();
    const first = ui.reads[0];
    assert.ok(first);
    await advance(14_999);
    assert.equal(first.aborted, false);
    await advance(1);
    assert.equal(first.aborted, true);
    await advance(3_999);
    ui.expect("GET");
    await advance(1);
    ui.expect("GET", "GET");
    assert.equal(ui.reads[1]?.aborted, false);
    ui.shows(TEXT.researchCase.indexReady(7));
    await act(async () => { ui.blocked.resolve(state(9)); });
    await advance(8_000);
    ui.shows(TEXT.researchCase.indexReady(7));
    ui.expect("GET", "GET");
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a pending retry survives the GET deadline and its stalled confirmation recovers without another POST", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const advance = (ms: number) => act(async () => { context.mock.timers.tick(ms); });
  const ui = fixture();
  try {
    ui.pending(1);
    await ui.mount();
    const button = ui.button();
    assert.equal(button.props.disabled, false);
    const click = button.props.onClick;
    assert.ok(typeof click === "function");
    await act(async () => { click(); });
    ui.expect("GET", "POST");
    for (let n = 2; n <= 5; n++) {
      ui.pending(n);
      await advance(4_000);
      ui.shows(TEXT.researchCase.indexPending(n));
      assert.equal(ui.button().props.disabled, true, "a poll cannot unlock a pending write");
    }
    ui.expect("GET", "POST", "GET", "GET", "GET", "GET");
    assert.equal(ui.writes[0]?.aborted ?? false, false);
    ui.hold();
    await act(async () => { ui.write.resolve({ ready: 7, failed: 0 }); });
    const methods = ["GET", "POST", "GET", "GET", "GET", "GET", "GET"];
    ui.expect(...methods);
    const check = ui.reads.at(-1);
    assert.ok(check);
    await advance(14_999);
    assert.equal(check.aborted, false);
    assert.equal(ui.button().props.disabled, true);
    await advance(1);
    assert.equal(check.aborted, true);
    assert.equal(ui.button().props.disabled, false, "confirmation timeout must release the retry button");
    ui.shows(TEXT.researchCase.indexPending(5));
    ui.pending(0);
    await advance(3_999);
    ui.expect(...methods);
    await advance(1);
    ui.expect(...methods, "GET");
    ui.shows(TEXT.researchCase.indexReady(7));
    await act(async () => { ui.blocked.resolve(state(9)); });
    await advance(8_000);
    ui.shows(TEXT.researchCase.indexReady(7));
    ui.expect(...methods, "GET");
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});
