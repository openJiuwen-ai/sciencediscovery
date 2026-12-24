// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { TEXT } from "../src/text.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
const status = { scopeId: "project:current", generation: 1, nativeVerified: false, channels: [] };
const files = [{ id: "note", name: "note.txt" }];
const versions = [{ id: "v1", artifactId: "note", version: 1 }];
const starting = () => Object.assign(new Error("starting"), { status: 503 });

function fixture() {
  let view!: ReactTestRenderer;
  const calls: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const hold = Promise.withResolvers<unknown>();
  let held = "";
  let startingPath = "";
  const client = {
    async request(path: string, init?: RequestInit) {
      const op = path.split("/").at(-1);
      assert.ok(op);
      calls.push(op);
      signals.push(init?.signal ?? undefined);
      if (op === startingPath) { startingPath = ""; throw starting(); }
      if (op === held) { held = ""; return hold.promise; }
      if (op === "research-history") return status;
      if (op === "artifacts") return files;
      if (op === "versions") return versions;
      throw new Error("unexpected call");
    },
  };
  const button = (label: string) => view.root.findAll(n => n.type === "button" && n.props.children === label)[0];
  return {
    calls, signals, hold, button,
    stall: (path: string) => { held = path; },
    starting: (path: string) => { startingPath = path; },
    open: () => act(async () => { view = create(<HistoryChannelStatus client={client as never} sessionId="one" />); }),
    close: () => act(async () => { view?.unmount(); }),
    body: () => JSON.stringify(view.toJSON()),
    click: (label: string) => act(async () => {
      const node = button(label);
      assert.ok(node && !node.props.disabled, label);
      const action = node.props.onClick;
      assert.ok(typeof action === "function");
      action();
    }),
  };
}

for (const path of ["research-history", "artifacts", "versions"] as const) {
  test("an unresponsive " + path + " read expires and can be retried without stale output", async context => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const advance = (ms: number) => act(async () => { context.mock.timers.tick(ms); });
    const ui = fixture();
    try {
      ui.stall(path);
      await ui.open();
      const signal = ui.signals[ui.calls.indexOf(path)];
      assert.ok(signal);
      await advance(14_999);
      assert.equal(signal.aborted, false);
      await advance(1);
      assert.equal(signal.aborted, true);
      const expected = path === "research-history" ? TEXT.researchHistory.readFailed
        : path === "artifacts" ? TEXT.researchHistory.artifactsFailed : TEXT.researchHistory.versionsFailed;
      assert.ok(ui.body().includes(expected));
      assert.equal(ui.button(TEXT.researchHistory.query)?.props.disabled ?? true, true);
      await ui.click(path === "research-history" ? TEXT.researchHistory.retry : TEXT.researchHistory.retryLoading);
      assert.equal(ui.button(TEXT.researchHistory.query)?.props.disabled, false);
      assert.equal(ui.calls.filter(p => p === path).length, 2);
      const current = ui.body();
      const count = ui.calls.length;
      await act(async () => {
        ui.hold.resolve(path === "research-history" ? { ...status, scopeId: "project:obsolete" }
          : path === "artifacts" ? [{ id: "old", name: "obsolete" }]
          : [{ id: "old", artifactId: "note", version: 9 }]);
      });
      await advance(60_000);
      assert.equal(ui.body(), current);
      assert.equal(ui.calls.length, count);
      assert.ok(!ui.calls.includes("query"));
    } finally {
      await ui.close();
      context.mock.timers.reset();
    }
  });
}

test("startup backoff consumes the original budget and a late 503 cannot trigger another read", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = (ms: number) => act(async () => { context.mock.timers.tick(ms); });
  const ui = fixture();
  try {
    ui.starting("research-history");
    ui.stall("research-history");
    await ui.open();
    await tick(49);
    assert.equal(ui.calls.filter(n => n === "research-history").length, 1);
    await tick(1);
    assert.equal(ui.calls.filter(n => n === "research-history").length, 2);
    const latest = ui.signals[ui.calls.lastIndexOf("research-history")];
    await tick(14_949);
    assert.equal(latest?.aborted, false);
    await tick(1);
    assert.equal(latest?.aborted, true);
    assert.ok(ui.body().includes(TEXT.researchHistory.readFailed));
    await act(async () => { ui.hold.reject(starting()); });
    await tick(5000);
    assert.equal(ui.calls.filter(n => n === "research-history").length, 2);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("a hung explicit recheck unlocks on timeout, then requires a fresh status before querying", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = fixture();
  try {
    await ui.open();
    ui.stall("research-history");
    await ui.click(TEXT.researchHistory.retry);
    assert.equal(ui.button(TEXT.researchHistory.retry)?.props.disabled, true);
    await act(async () => { context.mock.timers.tick(15_000); });
    assert.equal(ui.button(TEXT.researchHistory.retry)?.props.disabled, false);
    assert.equal(ui.button(TEXT.researchHistory.query)?.props.disabled, true);
    await ui.click(TEXT.researchHistory.retry);
    assert.equal(ui.button(TEXT.researchHistory.query)?.props.disabled, false);
    assert.equal(ui.calls.filter(n => n === "research-history").length, 3);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("the metadata budget does not cancel or replay the explicit history query", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ui = fixture();
  try {
    await ui.open();
    ui.stall("query");
    await ui.click(TEXT.researchHistory.query);
    await act(async () => { context.mock.timers.tick(60_000); });
    assert.equal(ui.signals.at(-1)?.aborted, false);
    assert.equal(ui.calls.filter(n => n === "query").length, 1);
    await act(async () => {
      ui.hold.resolve({ ...status, object: { versionId: "v1" }, hits: [] });
    });
    assert.ok(ui.body().includes(TEXT.researchHistory.noHits));
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});
