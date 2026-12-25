// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiClient } from "../src/api/client.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { CaseIndexStatus } from "../src/views/CaseIndexStatus.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

test("closing the card aborts its three GETs even inside a 503 error body, without a late retry", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const oldFetch = globalThis.fetch;
  const pending: { path: string; signal?: AbortSignal | null; finish: () => void }[] = [];
  globalThis.fetch = async (input, init) => {
    const response = new Response(null, { status: 503 });
    const hold = Promise.withResolvers<never>();
    response.json = () => hold.promise;
    pending.push({ path: String(input), signal: init?.signal,
      finish: () => hold.reject(new DOMException("Cancelled body", "AbortError")) });
    return response;
  };
  const client = new ApiClient("fixture");
  let view!: ReactTestRenderer;
  const toggle = () => act(async () => {
    const click = view.root.findByProps({ className: "evolve-memory-toggle" }).props.onClick;
    assert.ok(typeof click === "function");
    click();
  });
  try {
    await act(async () => {
      view = create(<EvolveMemoryCard client={client} readOnly={false} sessionId="note" refreshToken={0} />);
    });
    assert.equal(pending.length, 0);
    await toggle();
    assert.deepEqual(pending.map(p => p.path).sort(), ["artifacts", "research-cases/index", "research-history"]
      .map(s => "/api/sessions/note/" + s));
    for (const req of pending) assert.equal(req.signal?.aborted, false, req.path);
    await toggle();
    for (const req of pending) assert.equal(req.signal?.aborted, true, req.path);
    await act(async () => { for (const req of pending) req.finish(); });
    await act(async () => { context.mock.timers.tick(8000); });
    assert.equal(pending.length, 3);
    await toggle();
    assert.equal(pending.length, 6);
    for (const req of pending.slice(3)) assert.equal(req.signal?.aborted, false);
  } finally {
    await act(async () => { view?.unmount(); });
    await act(async () => { for (const req of pending) req.finish(); });
    context.mock.timers.reset();
    globalThis.fetch = oldFetch;
  }
});

test("a late success ignored by the transport cannot replace the next client's list", async () => {
  const oldStatus = Promise.withResolvers<unknown>();
  const oldFiles = Promise.withResolvers<unknown>();
  const signals: (AbortSignal | undefined | null)[] = [];
  const first = { request(path: string, init?: RequestInit) {
    signals.push(init?.signal);
    return path.endsWith("/artifacts") ? oldFiles.promise : oldStatus.promise;
  } };
  const second = new StubClient().reply({ scopeId: "project:current", channels: [] }).reply([]);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<HistoryChannelStatus client={first as never} sessionId="same" />); });
    await act(async () => { view.update(<HistoryChannelStatus client={second.asClient()} sessionId="same" />); });
    assert.deepEqual(signals.map(s => s?.aborted), [true, true]);
    const current = JSON.stringify(view.toJSON());
    assert.ok(current.includes("project:current"));
    await act(async () => {
      oldStatus.resolve({ scopeId: "project:obsolete", channels: [] });
      oldFiles.resolve([{ id: "obsolete", name: "old-note.txt" }]);
    });
    assert.equal(JSON.stringify(view.toJSON()), current);
    assert.equal(signals.length, 2);
    assert.equal(second.calls.length, 2);
    assert.ok(second.calls.every(c => c.init.signal?.aborted === false));
  } finally { await act(async () => view?.unmount()); }
});

test("closing a panel never aborts or replays an index write", async () => {
  const write = Promise.withResolvers<unknown>();
  const stub = new StubClient().reply({
    scopeId: "project:fixture", counts: { ready: 0, building: 0, pending: 1, failed: 0 }, entries: [],
  }).reply(write.promise);
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<CaseIndexStatus client={stub.asClient()} sessionId="notes" />); });
  try {
    await act(async () => {
      const click = view.root.findByProps({ className: "case-index-retry" }).props.onClick;
      assert.ok(typeof click === "function");
      click();
    });
  } finally { await act(async () => view.unmount()); }
  await act(async () => { write.resolve({ scopeId: "project:fixture", ready: 1, failed: 0, attempted: 1 }); });
  assert.deepEqual(stub.calls.map(c => c.init.method ?? "GET"), ["GET", "POST"]);
  assert.notEqual(stub.calls[1]?.init.signal?.aborted, true);
});
