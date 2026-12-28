// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02-02 华为账号登录、系统浏览器回调与取消 — 重入、先到回调与依赖失败补盲。
 * The bridge is an ordered event source: a ticket can arrive before open()
 * settles, and only the first result of a live flow may be adopted.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { SIGN_IN_DEADLINE_MS, startBrowserSignIn } from "../src/auth/browser-signin.js";

type Callback = (result: { flowId: string; ticket?: string; error?: string }) => void;
const flush = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

async function withWindow(value: unknown, run: () => Promise<void>): Promise<void> {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = value;
  try {
    await run();
  } finally {
    if (had) (globalThis as Record<string, unknown>).window = previous;
    else delete (globalThis as Record<string, unknown>).window;
  }
}

test("M02-02 并｜a repeated callback adopts only the first ticket and unsubscribes once", async () => {
  let deliver: Callback | undefined;
  let unsubscribed = 0;
  const cancels: Array<string | undefined> = [];
  const bridge = {
    begin: async () => ({ flowId: "flow-first", callbackUrl: "http://127.0.0.1:43301/callback/first" }),
    open: async () => {},
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { unsubscribed += 1; deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn((callbackUrl) => `https://accounts.test/start?returnUrl=${encodeURIComponent(callbackUrl)}`);
    await flush();
    const registered = deliver;
    assert.ok(registered, "the flow subscribed to the shell result before opening the browser");
    registered({ flowId: "flow-first", ticket: "ticket-first" });
    assert.deepEqual(await flow.result, { ticket: "ticket-first" });
    assert.equal(unsubscribed, 1);

    // A duplicated deliverable held by a buggy bridge must not adopt a second ticket.
    registered({ flowId: "flow-first", ticket: "ticket-second" });
    flow.cancel();
    await flush();
    assert.deepEqual(await flow.result, { ticket: "ticket-first" });
    assert.equal(unsubscribed, 1, "finishing unsubscribed exactly once");
    assert.deepEqual(cancels, [], "a finished flow is not cancelled again by a late gesture");
  });
});

test("M02-02 并｜a callback that arrives while open is still pending is delivered without a second open", async () => {
  let deliver: Callback | undefined;
  let releaseOpen!: () => void;
  const openPending = new Promise<void>((resolve) => { releaseOpen = resolve; });
  const opened: string[] = [];
  const cancels: Array<string | undefined> = [];
  const bridge = {
    begin: async () => ({ flowId: "flow-fast", callbackUrl: "http://127.0.0.1:43302/callback/fast" }),
    open: (url: string) => { opened.push(url); return openPending; },
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn((callbackUrl) => `https://accounts.test/start?returnUrl=${encodeURIComponent(callbackUrl)}`);
    await flush();
    assert.equal(opened.length, 1, "the browser was asked to open once");
    assert.ok(deliver);
    deliver({ flowId: "flow-fast", ticket: "ticket-before-open-resolved" });
    assert.deepEqual(await flow.result, { ticket: "ticket-before-open-resolved" });
    releaseOpen();
    await flush();
    assert.equal(opened.length, 1);
    assert.deepEqual(cancels, []);
  });
});

test("M02-02 故｜a bridge that cannot start reports its failure without opening the browser or cancelling an unknown flow", async () => {
  const cancels: Array<string | undefined> = [];
  let opens = 0;
  let unsubscribed = 0;
  const bridge = {
    begin: async () => { throw new Error("loopback listener unavailable"); },
    open: async () => { opens += 1; },
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: () => () => { unsubscribed += 1; },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn(() => "https://accounts.test/start");
    assert.deepEqual(await flow.result, { error: "loopback listener unavailable" });
    await flush();
    assert.deepEqual(cancels, [], "without a flow id the renderer must not send an unscoped cancel that could stop a newer flow");
    assert.equal(unsubscribed, 1);
    assert.equal(opens, 0, "a flow with no callback server never opens the browser");
  });
});

test("M02-02 故｜when opening the browser fails the flow reports it, releases the callback, and a second attempt can sign in", async () => {
  let deliver: Callback | undefined;
  const cancels: Array<string | undefined> = [];
  let begins = 0;
  let refuseNextOpen = true;
  const opened: string[] = [];
  const bridge = {
    begin: async () => {
      begins += 1;
      return { flowId: `flow-retry-${begins}`, callbackUrl: `http://127.0.0.1:43304/callback/retry-${begins}` };
    },
    open: async (url: string) => {
      opened.push(url);
      if (refuseNextOpen) {
        refuseNextOpen = false;
        throw new Error("OS refused to open the browser");
      }
    },
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const first = startBrowserSignIn(() => "https://accounts.test/start");
    assert.deepEqual(await first.result, { error: "OS refused to open the browser" });
    await flush();
    assert.deepEqual(cancels, ["flow-retry-1"], "only the callback server for the failed attempt is closed");

    const second = startBrowserSignIn((callbackUrl) => `https://accounts.test/start?returnUrl=${encodeURIComponent(callbackUrl)}`);
    await flush();
    deliver?.({ flowId: "flow-retry-2", ticket: "ticket-after-retry" });
    assert.deepEqual(await second.result, { ticket: "ticket-after-retry" });
    assert.equal(opened.length, 2);
    assert.deepEqual(cancels, ["flow-retry-1"]);
  });
});

test("M02-02 态｜a deadline that fires while begin is pending never opens the late browser URL and closes the orphan callback", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let armed: { run: () => void; delay: number } | undefined;
  let releaseBegin!: (value: { flowId: string; callbackUrl: string }) => void;
  const cancels: Array<string | undefined> = [];
  let opens = 0;
  const bridge = {
    begin: () => new Promise<{ flowId: string; callbackUrl: string }>((resolve) => { releaseBegin = resolve; }),
    open: async () => { opens += 1; },
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: () => () => {},
  };
  (globalThis as { setTimeout: unknown }).setTimeout = (run: () => void, delay: number) => {
    if (delay === SIGN_IN_DEADLINE_MS) {
      armed = { run, delay };
      return { unref: () => {} };
    }
    return originalSetTimeout(run, delay);
  };
  (globalThis as { clearTimeout: unknown }).clearTimeout = (handle: unknown) => {
    if (typeof handle !== "object") originalClearTimeout(handle as ReturnType<typeof setTimeout>);
  };
  try {
    await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
      const flow = startBrowserSignIn(() => "https://accounts.test/late");
      assert.ok(armed, "the interactive deadline is armed");
      armed.run();
      assert.deepEqual(await flow.result, { error: "timeout" });
      assert.deepEqual(cancels, [undefined], "with no flow id yet, the timeout asks the shell to stop its active attempt");
      releaseBegin({ flowId: "flow-too-late", callbackUrl: "http://127.0.0.1:43305/callback/too-late" });
      await flush();
      assert.deepEqual(cancels, [undefined, "flow-too-late"], "the server that finished listening after the timeout is then closed by its own id");
      assert.equal(opens, 0, "an abandoned flow must not open a late URL");
    });
  } finally {
    (globalThis as { setTimeout: unknown }).setTimeout = originalSetTimeout;
    (globalThis as { clearTimeout: unknown }).clearTimeout = originalClearTimeout;
  }
});
