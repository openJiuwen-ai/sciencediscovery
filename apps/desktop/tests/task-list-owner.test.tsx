// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import React from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import { useEvolve, type EvolveHandle } from "../src/evolve/use-evolve.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const row = (id: string, status = "succeeded", sessionId = "same") => ({ id, sessionId, status });

function client(...replies: Array<() => Promise<unknown>>) {
  const panels: string[] = [];
  const lists: string[] = [];
  const api = {
    async request(path: string, init?: RequestInit) {
      assert.equal(init?.method ?? "GET", "GET");
      if (path === "/api/evolve/status") return { state: "ready", canInitialize: false };
      if (path.startsWith("/api/evolve/runs?")) {
        lists.push(path);
        const next = replies.shift();
        assert.ok(next, "unplanned list read");
        return next();
      }
      panels.push(path);
      if (path.endsWith("/artifacts")) return [];
      if (path.endsWith("/research-history")) return { scopeId: "project:p", generation: 1, channels: [] };
      return { scopeId: "project:p", entries: [], counts: { ready: 0, pending: 0, building: 0, failed: 0 } };
    },
  } as unknown as ApiClient;
  return { api, lists, panels };
}

function fixture() {
  const frames: string[][] = [];
  let current!: EvolveHandle;
  let view!: ReactTestRenderer;
  function Probe({ api }: { api: ApiClient }) {
    current = useEvolve(api, "same");
    frames.push(current.runs.map((run) => run.id));
    return current.runs.some((run) => run.sessionId === "same")
      ? <EvolveMemoryCard client={api} sessionId="same" readOnly={false} refreshToken={0} />
      : null;
  }
  return {
    frames,
    handle: () => current,
    expand: () => act(async () => {
      const toggle = view.root.findByProps({ className: "evolve-memory-toggle" });
      assert.equal(toggle.props["aria-expanded"], false);
      const click = toggle.props.onClick;
      assert.ok(typeof click === "function");
      click();
    }),
    change: (api: ApiClient) => act(async () => {
      frames.length = 0;
      const element = <Probe api={api} />;
      if (view) view.update(element);
      else view = create(element);
    }),
    refresh: () => act(async () => { await current.refresh(); }),
    close: () => act(async () => view?.unmount()),
  };
}

for (const late of ["success", "failure"] as const) {
  test("same ID, new client: no inherited reads or poll after a late " + late, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const wait = Promise.withResolvers<unknown>();
    const old = client(async () => [row("old", "running")], () => wait.promise);
    const next = client(async () => { throw new Error("temporarily offline"); }, async () => [row("new")]);
    const ui = fixture();
    try {
      await ui.change(old.api);
      assert.deepEqual(old.panels, []);
      await ui.expand();
      assert.equal(old.panels.length, 3);
      await ui.refresh();
      assert.equal(old.lists.length, 2);
      await ui.change(next.api);
      await act(async () => {
        if (late === "success") wait.resolve([row("stale", "running")]);
        else wait.reject(new Error("stale error"));
      });
      await act(async () => { context.mock.timers.tick(3000); });
      assert.deepEqual(ui.frames.flat(), []);
      assert.equal(ui.handle().error, "temporarily offline");
      assert.deepEqual(next.panels, []);
      assert.equal(next.lists.length, 1);
      assert.equal(old.lists.length, 2);
      await ui.refresh();
      assert.equal(ui.handle().runs[0]?.id, "new");
      assert.deepEqual(next.panels, []);
      await ui.expand();
      assert.equal(next.panels.length, 3);
      assert.equal(ui.handle().error, undefined);
    } finally {
      await ui.close();
      context.mock.timers.reset();
    }
  });
}

test("returning to the first client waits for its own new response", async () => {
  const pending = Promise.withResolvers<unknown>();
  const returning = Promise.withResolvers<unknown>();
  const first = client(async () => [row("first")], () => returning.promise);
  const second = client(() => pending.promise);
  const ui = fixture();
  try {
    await ui.change(first.api);
    await ui.expand();
    await ui.change(second.api);
    assert.deepEqual(second.panels, []);
    await ui.change(first.api);
    await act(async () => { pending.resolve([row("too late")]); });
    assert.deepEqual(ui.frames.flat(), []);
    assert.equal(first.panels.length, 3);
    await act(async () => { returning.resolve([]); });
    assert.deepEqual(ui.frames.flat(), []);
    assert.equal(first.panels.length, 3);
  } finally {
    await ui.close();
  }
});

test("a list ignores another session's rows for both display and polling", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = client(async () => [row("unrelated", "running", "other"), row("owned")]);
  const ui = fixture();
  try {
    await ui.change(source.api);
    assert.deepEqual(ui.handle().runs.map((item) => item.id), ["owned"]);
    await ui.expand();
    assert.equal(source.panels.length, 3);
    await act(async () => { context.mock.timers.tick(3000); });
    assert.equal(source.lists.length, 1);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("the same client's transient refresh failure preserves its last list and cadence", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = client(async () => [row("owned", "running")],
    async () => { throw new Error("transient"); }, async () => []);
  const ui = fixture();
  try {
    await ui.change(source.api);
    await ui.expand();
    await ui.refresh();
    assert.equal(ui.handle().runs[0]?.id, "owned");
    assert.equal(source.panels.length, 3);
    await act(async () => { context.mock.timers.tick(3000); });
    assert.deepEqual(ui.handle().runs, []);
    assert.equal(source.lists.length, 3);
    assert.equal(source.panels.length, 3);
  } finally {
    await ui.close();
    context.mock.timers.reset();
  }
});

test("active list poll does not restart on the previous client during swap commit", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = client(async () => [row("previous", "running")], async () => []);
  const next = client(async () => []);
  let view!: ReactTestRenderer;
  function Frame({ api }: { api: ApiClient }) {
    const handle = useEvolve(api, "same");
    React.useLayoutEffect(() => {
      if (api === next.api) context.mock.timers.tick(1);
    }, [api]);
    return <div>{handle.runs.length}</div>;
  }
  try {
    await act(async () => { view = create(<Frame api={previous.api} />); });
    await act(async () => { context.mock.timers.tick(2999); });
    await act(async () => { view.update(<Frame api={next.api} />); });
    await act(async () => { context.mock.timers.tick(3000); });
    assert.equal(next.lists.length, 1);
    assert.equal(previous.lists.length, 1, "old client list count");
  } finally {
    await act(async () => { view?.unmount(); });
    context.mock.timers.reset();
  }
});
