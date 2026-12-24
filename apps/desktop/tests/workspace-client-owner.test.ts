// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { createElement } from "react";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { useWorkspaceClient } from "../src/app/use-workspace-client.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

async function fixture() {
  let current!: ReturnType<typeof useWorkspaceClient>;
  let view!: ReactTestRenderer;
  let count = 0;
  const reject = () => { count += 1; };
  function Frame() {
    current = useWorkspaceClient("first", reject);
    return null;
  }
  await act(async () => { view = create(createElement(Frame)); });
  return {
    read: () => current,
    count: () => count,
    close: () => act(async () => { view.unmount(); }),
  };
}

for (const kind of ["request", "fetchStream"] as const) {
  test("a late " + kind + " rejection only belongs to its original client", async (context) => {
    const held = Promise.withResolvers<Response>();
    context.mock.method(globalThis, "fetch", () => held.promise);
    const ui = await fixture();
    try {
      const first = ui.read();
      const pending = first.client[kind]("/fixture");
      const rejected = assert.rejects(pending, { status: 401 });
      await act(async () => { first.setToken("second"); });
      await act(async () => {
        held.resolve(Response.json({ error: "expired" }, { status: 401 }));
        await rejected;
        first.onAuthRejected();
      });
      assert.equal(ui.count(), 0);
      assert.equal(ui.read().token, "second");
      const second = ui.read();
      await act(async () => { second.client.reportAuthStatus(403); });
      assert.equal(ui.count(), 0);
      await act(async () => {
        second.client.reportAuthStatus(401);
        second.onAuthRejected();
      });
      assert.equal(ui.count(), 1);
      assert.equal(ui.read().token, "");
    } finally {
      await ui.close();
    }
  });
}

test("batched changes including a return to the original value retire the first client", async () => {
  const ui = await fixture();
  try {
    const first = ui.read();
    await act(async () => {
      first.setToken("second");
      first.client.reportAuthStatus(401);
      first.setToken("first");
      first.onAuthRejected();
    });
    assert.equal(ui.read().token, "first");
    assert.notEqual(ui.read().client, first.client);
    await act(async () => { first.onAuthRejected(); });
    assert.equal(ui.count(), 0);
    await act(async () => { ui.read().onAuthRejected(); });
    assert.equal(ui.count(), 1);
  } finally {
    await ui.close();
  }
});

test("an unmounted workspace cannot affect the replacement", async () => {
  const ui = await fixture();
  const previous = ui.read();
  await ui.close();
  previous.client.reportAuthStatus(401);
  previous.onAuthRejected();
  assert.equal(ui.count(), 0);
});
