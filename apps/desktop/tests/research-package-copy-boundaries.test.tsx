// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Synthetic component boundaries only. No network, status GETs or real files.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const createdAt = "2026-01-01T00:00:00.000Z";
const ready = {
  sourceSessionId: "A", id: "op-A", createdAt, state: "ready", entrySessionId: "copy-A", sessionIds: ["copy-A"],
};

async function flush(run: () => void) {
  await act(async () => { run(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

async function mount(context: TestContext, stall: "POST" | "refresh") {
  const globals = globalThis as { document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  const oldDoc = Object.getOwnPropertyDescriptor(globals, "document");
  const oldAct = Object.getOwnPropertyDescriptor(globals, "IS_REACT_ACT_ENVIRONMENT");
  const posts: string[] = [], opened: string[] = [], unexpected: string[] = [];
  let refreshes = 0, aborts = 0;
  let finishRetry!: () => void, finishRefresh!: () => void, failRefresh!: () => void;
  const replay = new Promise<typeof ready>(resolve => { finishRetry = () => resolve(ready); });
  const client = {
    async request(path: string, init?: RequestInit) {
      if (init?.method !== "POST" || path !== "/api/sessions/A/research-continuations") {
        unexpected.push(path);
        throw new Error("Unscripted request");
      }
      posts.push(JSON.parse(String(init.body)).requestId);
      if (posts.length > 1) return replay;
      if (stall === "refresh") return ready;
      // The server may have committed the operation. Only an actual transport
      // cancellation can settle this unanswered acknowledgement.
      const signal = init.signal;
      return new Promise<never>((_, reject) => {
        const cancel = () => { aborts++; reject(signal?.reason); };
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel, { once: true });
      });
    },
  };
  const onRefresh = async () => {
    if (++refreshes !== 1 || stall !== "refresh") return;
    await new Promise<void>((resolve, reject) => {
      finishRefresh = resolve;
      failRefresh = () => reject(new Error("obsolete-refresh-error"));
    });
  };
  const projects = [{ id: "p1", name: "Inbox", createdAt, remoteRunnerHostIds: [], settingsOverrides: {} }];
  let view!: ReturnType<typeof create>;
  context.after(async () => {
    try {
      if (view) await flush(() => view.unmount());
      assert.deepEqual(unexpected, []);
    } finally {
      context.mock.timers.reset();
      if (oldDoc) Object.defineProperty(globals, "document", oldDoc);
      else delete globals.document;
      if (oldAct) Object.defineProperty(globals, "IS_REACT_ACT_ENVIRONMENT", oldAct);
      else delete globals.IS_REACT_ACT_ENVIRONMENT;
    }
  });
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.document = { activeElement: null, addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [] };
  context.mock.timers.enable({ apis: ["setTimeout"] });
  // AbortSignal.timeout normally uses Node's private clock.
  context.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Synthetic deadline", "TimeoutError")), ms);
    return controller.signal;
  });
  await flush(() => {
    view = create(<ResearchPackage client={client as never} projects={projects} request={undefined}
      detail={{ id: "A", title: "A", projectId: "p1", messages: [], researchSnapshot: {
        operationId: "snapshot-A", packageChecksum: "sum-A", role: "imported_snapshot",
        state: "ready", sessionIds: ["A"], createdAt, continuationAvailable: true,
      } } as never}
      onRefresh={onRefresh} onOpen={id => { opened.push(id); }} />);
  });
  const button = () => {
    const control = view.root.findAll(node => node.type === "button" && node.props.children === TEXT.researchPackage.continue)[0];
    assert.ok(control);
    return control;
  };
  const click = () => {
    const control = button();
    assert.equal(control.props.disabled, false, "manual retry is still locked");
    return flush(() => { (control.props.onClick as () => void)(); });
  };
  const tick = () => flush(() => context.mock.timers.tick(60_000));
  await click();
  assert.equal(posts.length, 1);
  const original = posts[0]!;
  assert.ok(typeof original === "string" && original.length > 0);
  assert.equal(refreshes, stall === "POST" ? 0 : 1);
  // A generous virtual budget avoids pinning the implementation's exact timeout.
  for (let n = 0; n < 10 && !opened.length && button().props.disabled; n++) await tick();
  assert.deepEqual(posts, [original], "no automatic resubmission");
  return {
    posts, opened, button, tick, aborts,
    retry: async () => {
      await click();
      assert.deepEqual(posts, [original, original], "manual retry must replay the original request id");
      assert.equal(button().props.disabled, true);
    },
    finishRetry: () => flush(finishRetry),
    settleOld: (reject: boolean) => flush(reject ? failRefresh : finishRefresh),
    markup: () => JSON.stringify(view.toJSON()),
  };
}

test("a stalled copy POST is aborted and manual retry reuses the original identity", async context => {
  const ui = await mount(context, "POST");
  assert.equal(ui.aborts, 1, "the transport must receive an abort");
  assert.deepEqual(ui.opened, []);
  await ui.retry();
  await ui.finishRetry();
  await ui.tick();
  assert.equal(ui.posts.length, 2);
  assert.deepEqual(ui.opened, ["copy-A"]);
});

for (const late of ["success", "failure"] as const) {
  test(`a stalled refresh after ready cannot strand the copy or apply a late ${late}`, async context => {
    const ui = await mount(context, "refresh");
    // Either open the verified destination directly or allow a manual replay.
    // Do not require a particular alert, timeout message or navigation policy.
    const manual = ui.opened.length === 0;
    if (manual) await ui.retry();
    if (late === "success") {
      await ui.settleOld(false);
      if (manual) {
        assert.deepEqual(ui.opened, [], "an obsolete refresh navigated during retry");
        assert.equal(ui.button().props.disabled, true, "an obsolete refresh unlocked an in-flight retry");
      }
    }
    if (manual) await ui.finishRetry();
    assert.deepEqual(ui.opened, ["copy-A"]);
    if (late === "failure") await ui.settleOld(true);
    await ui.tick();
    assert.deepEqual(ui.opened, ["copy-A"], "a single durable copy must open only once");
    assert.equal(ui.posts.length, manual ? 2 : 1);
    assert.ok(!ui.markup().includes("obsolete-refresh-error"));
  });
}
