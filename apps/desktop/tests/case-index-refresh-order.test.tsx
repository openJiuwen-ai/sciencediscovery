// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseIndexStatus } from "../src/views/CaseIndexStatus.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { TEXT } from "../src/text.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
const pending = { scopeId: "project:p", counts: { ready: 0, pending: 1, building: 0, failed: 0 }, entries: [] };
const ready = { ...pending, counts: { ...pending.counts, pending: 0, ready: 1 } };
const success = { scopeId: "project:p", attempted: 1, ready: 1, failed: 0 };

function mount(stub: StubClient) {
  let view: ReactTestRenderer;
  const client = stub.asClient();
  const element = (refreshToken: number) => (
    <CaseIndexStatus client={client} sessionId="task" refreshToken={refreshToken} />
  );
  return {
    show: () => act(async () => { view = create(element(0)); }),
    refresh: () => act(async () => { view.update(element(1)); }),
    close: () => act(async () => { view?.unmount(); }),
    retry: () => act(async () => {
      const click = view.root.findByType("button").props.onClick;
      assert.ok(typeof click === "function");
      click();
    }),
    noOutcome: () => assert.equal(view.root.findAllByProps({ className: "case-index-outcome" }).length, 0),
    methods: () => stub.calls.map(({ init }) => init.method ?? "GET"),
    ready: () => {
      assert.equal(view.root.findAllByType("button").length, 0, "a stale retry button appeared");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchCase.indexReady(1)));
    },
    busy: () => assert.equal(view.root.findByType("button").props.disabled, true),
    pending: () => assert.equal(view.root.findByType("button").props.disabled, false),
  };
}

test("a pre-retry poll cannot restore pending or restart polling after a successful retry", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof pending>();
  const ui = mount(new StubClient().reply(pending).reply(late.promise).reply(success).reply(ready));
  try {
    await ui.show();
    await act(async () => { context.mock.timers.tick(4000); });
    assert.deepEqual(ui.methods(), ["GET", "GET"]);
    await ui.retry();
    ui.ready();
    await act(async () => { late.resolve(pending); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "GET", "POST", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("an old retry GET cannot replace the same session's newer refresh", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof pending>();
  const ui = mount(new StubClient().reply(pending).reply(success).reply(late.promise).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.busy();
    await ui.refresh();
    ui.ready();
    await act(async () => { late.resolve(pending); });
    await act(async () => { context.mock.timers.tick(8000); });
    ui.ready();
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a successful retry cancels the initial pending timer", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = mount(new StubClient().reply(pending).reply(success).reply(ready).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a retry that first reports work after idle starts exactly one poll", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const idle = { ...ready, backends: [{ name: "semantic", enabled: true, unavailable: "offline" }] };
  const ui = mount(new StubClient().reply(idle).reply(success).reply(pending).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.pending();
    await act(async () => { context.mock.timers.tick(4000); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a failed status read after retry keeps the last status and retries only the GET", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = mount(new StubClient().reply(pending).reply(success).fail(new Error("retry read failed")).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.pending();
    await act(async () => { context.mock.timers.tick(4000); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a retry POST finishing after a refresh still reads its committed status", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof success>();
  const ui = mount(new StubClient().reply(pending).reply(late.promise).reply(pending).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    await ui.refresh();
    ui.busy();
    await ui.retry();
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET"]);
    await act(async () => { late.resolve(success); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});


test("a new status can release a superseded retry GET without unlocking the next POST", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers<typeof ready>();
  const second = Promise.withResolvers<typeof success>();
  const ui = mount(new StubClient().reply(pending).reply(success).reply(first.promise)
    .reply(pending).reply(second.promise).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.busy();
    await ui.refresh();
    ui.pending();
    await ui.retry();
    ui.busy();
    await act(async () => { first.resolve(ready); });
    ui.busy();
    await act(async () => { second.resolve(success); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET", "POST", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a rejected POST releases the button but never schedules a duplicate POST", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = mount(new StubClient().reply(pending).fail(new Error("unavailable")).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    ui.pending();
    await act(async () => { context.mock.timers.tick(4000); });
    ui.ready();
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a pending timer cannot start another read while the retry status is in flight", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof ready>();
  const ui = mount(new StubClient().reply(pending).reply(success).reply(late.promise));
  try {
    await ui.show();
    await act(async () => { context.mock.timers.tick(3999); });
    await ui.retry();
    await act(async () => { context.mock.timers.tick(8000); });
    ui.busy();
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET"]);
    await act(async () => { late.resolve(ready); });
    ui.ready();
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

for (const result of ["success", "failure"] as const) {
  test("closing and immediately reopening does not duplicate a retry that ends in " + result, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const late = Promise.withResolvers<typeof success>();
    const stub = new StubClient().reply(pending).reply(late.promise).reply(pending);
    const ui = mount(stub);
    try {
      await ui.show();
      await ui.retry();
      await ui.close();
      await ui.show();
      await ui.retry(); // Invoke the handler directly, even if React has disabled the button.
      assert.deepEqual(ui.methods(), ["GET", "POST", "GET"], "remount must not let a second POST through");
      ui.busy();
      stub.reply(result === "success" ? ready : pending).reply(success).reply(ready);
      await act(async () => {
        if (result === "success") late.resolve(success);
        else late.reject(new Error("fixture unavailable"));
      });
      if (result === "failure") {
        ui.pending();
        await ui.retry();
      }
      ui.ready();
      await act(async () => { context.mock.timers.tick(8000); });
      const expected = ["GET", "POST", "GET", "GET"];
      if (result === "failure") expected.push("POST", "GET");
      assert.deepEqual(ui.methods(), expected);
    } finally {
      await ui.close();
      context.mock.timers.reset();
    }
  });
}

test("finishing while collapsed never initiates a read and does not block the next open", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof success>();
  const ui = mount(new StubClient().reply(pending).reply(late.promise).reply(pending).reply(success).reply(ready));
  try {
    await ui.show();
    await ui.retry();
    await ui.close();
    await act(async () => { late.resolve(success); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST"]);
    await ui.show();
    ui.pending();
    await ui.retry();
    ui.ready();
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "POST", "GET"]);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

for (const difference of ["session", "client"] as const) {
  test("pending retry does not lock another " + difference, async () => {
    const late = Promise.withResolvers<typeof success>();
    const original = new StubClient().reply(pending).reply(late.promise);
    const other = difference === "session" ? original : new StubClient();
    other.reply(pending).reply(success).reply(ready);
    const ui = mount(original);
    let second!: ReactTestRenderer;
    try {
      await ui.show();
      await ui.retry();
      await ui.close();
      await act(async () => {
        second = create(<CaseIndexStatus client={other.asClient()} sessionId={difference === "session" ? "elsewhere" : "task"} />);
      });
      const retry = second.root.findByType("button");
      assert.equal(retry.props.disabled, false);
      const click = retry.props.onClick;
      assert.ok(typeof click === "function");
      await act(async () => { click(); });
      await act(async () => { late.resolve(success); });
      assert.equal(second.root.findAllByType("button").length, 0);
      assert.equal(other.calls.length, difference === "session" ? 5 : 3);
      assert.equal(original.calls[1]?.init.method, "POST");
      assert.equal(other.calls.at(-2)?.init.method, "POST");
    } finally {
      await act(async () => { second?.unmount(); });
    }
  });
}

test("a pending retry only wakes the most recently opened panel and does not replay its old result", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers<typeof success>();
  const stub = new StubClient().reply(pending).reply(late.promise);
  const ui = mount(stub);
  try {
    await ui.show();
    await ui.retry();
    for (let i = 0; i < 3; ++i) {
      await ui.close();
      stub.reply(pending);
      await ui.show();
    }
    stub.reply(ready);
    await act(async () => { late.resolve({ ...success, ready: 999 }); });
    ui.ready();
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(ui.methods(), ["GET", "POST", "GET", "GET", "GET", "GET"]);
    ui.noOutcome();
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});
