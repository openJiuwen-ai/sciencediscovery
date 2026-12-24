// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React, { useLayoutEffect } from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CaseIndexStatus } from "../src/views/CaseIndexStatus.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const pending = { scopeId: "project:p", counts: { ready: 0, pending: 1, building: 0, failed: 0 }, entries: [] };
const ready = { ...pending, counts: { ...pending.counts, pending: 0, ready: 1 } };
const channel = { scopeId: "project:p", generation: 1, nativeVerified: false, channels: [] };

test("Memory is opt-in, stops polling on collapse and forgets the last session", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = new StubClient().reply(pending).reply(channel).reply([])
    .reply(pending).reply(channel).reply([]).reply(ready).reply(channel).reply([]);
  const client = stub.asClient();
  let view!: ReactTestRenderer;
  const card = (id: string, refreshToken = 0) => (
    <EvolveMemoryCard client={client} key={id} readOnly={id === "snapshot"} refreshToken={refreshToken} sessionId={id} />
  );
  const toggle = () => view.root.findByProps({ className: "evolve-memory-toggle" });
  const click = () => act(async () => {
    const action = toggle().props.onClick;
    assert.ok(typeof action === "function");
    action();
  });
  try {
    await act(async () => { view = create(card("snapshot")); });
    assert.equal(toggle().props["aria-expanded"], false);
    assert.equal(stub.calls.length, 0);
    await click();
    assert.equal(toggle().props["aria-expanded"], true);
    assert.equal(view.root.findAllByProps({ className: "case-index-retry" }).length, 0);
    assert.equal(stub.calls.length, 3);
    await click();
    await act(async () => { view.update(card("snapshot", 1)); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.equal(stub.calls.length, 3);
    assert.equal(view.root.findAllByProps({ className: "evolve-memory-body" }).length, 0);
    await click();
    assert.equal(stub.calls.length, 6);
    await act(async () => { view.update(card("other")); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.equal(toggle().props["aria-expanded"], false);
    assert.equal(stub.calls.length, 6);
    await click();
    assert.deepEqual(stub.calls.slice(6).map(({ path }) => path), [
      "/api/sessions/other/research-cases/index",
      "/api/sessions/other/research-history",
      "/api/sessions/other/artifacts",
    ]);
  } finally {
    await act(async () => view?.unmount());
    context.mock.timers.reset();
  }
});

function OrdinaryChat({ onCommit }: { onCommit: () => void }) {
  useLayoutEffect(onCommit, [onCommit]);
  return <div>ordinary conversation</div>;
}

test("a poll expiring during the commit of an ordinary conversation cannot read the old index", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = new StubClient().reply(pending).reply(ready);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="task" />); });
    await act(async () => { context.mock.timers.tick(3999); });
    assert.equal(stub.calls.length, 1);
    // Fire the real timer between layout and passive cleanup, without
    // manually calling a callback that has already been cancelled.
    await act(async () => { view.update(<OrdinaryChat onCommit={() => context.mock.timers.tick(1)} />); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(stub.calls.map((call) => call.path), ["/api/sessions/task/research-cases/index"]);
  } finally {
    await act(async () => view?.unmount());
    context.mock.timers.reset();
  }
});

test("a mounted panel still polls while work is pending and stops when done", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = new StubClient().reply(pending).reply(ready);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="task" />); });
    await act(async () => { context.mock.timers.tick(4000); });
    assert.equal(stub.calls.length, 2);
    await act(async () => { context.mock.timers.tick(8000); });
    assert.equal(stub.calls.length, 2);
  } finally {
    await act(async () => view?.unmount());
    context.mock.timers.reset();
  }
});

test("an in-flight index read resolving on another panel cannot restart the old poll", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stale = Promise.withResolvers<typeof pending>();
  const stub = new StubClient().reply(pending).reply(stale.promise).reply(ready);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="old" />); });
    await act(async () => { context.mock.timers.tick(4000); });
    await act(async () => { view.update(<CaseIndexStatus client={stub.asClient()} sessionId="new" />); });
    await act(async () => { stale.resolve(pending); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.deepEqual(stub.calls.map(({ path }) => path.split("/")[3]), ["old", "old", "new"]);
  } finally {
    await act(async () => view?.unmount());
    context.mock.timers.reset();
  }
});

for (const change of ["client", "session"] as const) {
  test("a new " + change + " never looks up a previous panel's artifact", async () => {
    const initial = new StubClient().reply(channel).reply([{ id: "old-file", name: "note.txt" }]).reply([]);
    const next = change === "client" ? new StubClient() : initial;
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<HistoryChannelStatus client={initial.asClient()} sessionId="a" />); });
    try {
      assert.ok(initial.calls.some(({ path }) => path.endsWith("/artifacts/old-file/versions")));
      const offset = next.calls.length;
      const sessionId = change === "session" ? "b" : "a";
      const files = Promise.withResolvers<unknown[]>();
      next.reply(channel).reply(files.promise).reply([]);
      await act(async () => { view.update(<HistoryChannelStatus client={next.asClient()} sessionId={sessionId} />); });
      assert.deepEqual(next.calls.slice(offset).map(({ path }) => path), [
        "/api/sessions/" + sessionId + "/research-history",
        "/api/sessions/" + sessionId + "/artifacts",
      ]);
      assert.ok(!JSON.stringify(view.toJSON()).includes("note.txt"));
      await act(async () => { files.resolve([{ id: "new-file", name: "current.txt" }]); });
      assert.deepEqual(next.calls.slice(offset + 2).map(({ path }) => path), [
        "/api/sessions/" + sessionId + "/artifacts/new-file/versions",
      ]);
    } finally {
      await act(async () => view.unmount());
    }
  });
}

test("a read-only task keeps its progress but never offers the index write", async () => {
  const stub = new StubClient().reply(pending);
  const client = stub.asClient();
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<CaseIndexStatus client={client} sessionId="snapshot" readOnly />); });
    assert.equal(view.root.findAllByProps({ className: "case-index-status" }).length, 1);
    assert.equal(view.root.findAllByProps({ className: "case-index-retry" }).length, 0);
    assert.deepEqual(stub.calls.map((call) => call.init.method ?? "GET"), ["GET"]);
  } finally {
    await act(async () => view?.unmount());
  }
});

test("archive and restore change retry permission without resetting the visible index", async () => {
  const stub = new StubClient().reply(pending);
  const client = stub.asClient();
  const panel = (readOnly: boolean) => <CaseIndexStatus client={client} sessionId="task" readOnly={readOnly} />;
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(panel(false)); });
    const oldRetry = view.root.findByProps({ className: "case-index-retry" }).props.onClick as () => void;
    await act(async () => { view.update(panel(true)); });
    assert.equal(view.root.findAllByProps({ className: "case-index-status" }).length, 1);
    assert.equal(view.root.findAllByProps({ className: "case-index-retry" }).length, 0);
    await act(async () => { oldRetry(); });
    assert.equal(stub.calls.length, 1);
    await act(async () => { view.update(panel(false)); });
    assert.equal(view.root.findByProps({ className: "case-index-retry" }).props.disabled, false);
    assert.deepEqual(stub.calls.map((call) => call.init.method ?? "GET"), ["GET"]);
  } finally {
    await act(async () => view?.unmount());
  }
});
