// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { browserSignInAvailable, SIGN_IN_DEADLINE_MS, startBrowserSignIn } from "../src/auth/browser-signin.js";

type Callback = (result: { flowId: string; ticket?: string; error?: string }) => void;

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Install a fake `window` for the duration of one case, then restore it: the
 *  module feature-detects the shell bridge on `window.sdShell`. */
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

test("without the shell bridge the browser flow is unavailable", async () => {
  await withWindow(undefined, async () => {
    assert.equal(browserSignInAvailable(), false);
    const flow = startBrowserSignIn(() => "https://accounts.test/sign-in");
    assert.equal(await flow.result, null);
  });
});

test("the shell bridge opens the built URL and yields the callback ticket", async () => {
  const opened: string[] = [];
  let deliver: Callback | undefined;
  const bridge = {
    begin: async () => ({ flowId: "flow-1", callbackUrl: "http://127.0.0.1:43210/callback/flow-1" }),
    open: async (url: string) => { opened.push(url); },
    cancel: async () => {},
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    assert.equal(browserSignInAvailable(), true);
    const flow = startBrowserSignIn(
      (callbackUrl) => `https://accounts.test/v1/auth/huawei/start?returnUrl=${encodeURIComponent(callbackUrl)}`,
    );
    await tick();
    assert.deepEqual(opened, [
      "https://accounts.test/v1/auth/huawei/start?returnUrl=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback%2Fflow-1",
    ]);
    deliver?.({ flowId: "flow-1", ticket: "ticket-1" });
    assert.deepEqual(await flow.result, { ticket: "ticket-1" });
  });
});

test("the shell bridge reports a failed sign-in", async () => {
  let deliver: Callback | undefined;
  const bridge = {
    begin: async () => ({ flowId: "flow-2", callbackUrl: "http://127.0.0.1:43211/callback/flow-2" }),
    open: async () => {},
    cancel: async () => {},
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn((callbackUrl) => `https://accounts.test/start?returnUrl=${callbackUrl}`);
    await tick();
    deliver?.({ flowId: "flow-2", error: "access_denied" });
    assert.deepEqual(await flow.result, { error: "access_denied" });
  });
});

test("cancelling resolves the flow and closes the shell callback", async () => {
  const cancels: Array<string | undefined> = [];
  const bridge = {
    begin: async () => ({ flowId: "flow-3", callbackUrl: "http://127.0.0.1:43212/callback/flow-3" }),
    open: async () => {},
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: () => () => {},
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn((callbackUrl) => callbackUrl);
    await tick();
    flow.cancel();
    assert.equal(await flow.result, null);
    assert.deepEqual(cancels, ["flow-3"]);
  });
});

test("a flow the browser never calls back times out instead of spinning", async () => {
  // The real deadline is minutes away, so the timer is captured and fired by
  // hand: what matters is that a flow without a callback settles at all, and
  // that the shell's loopback server is released with it.
  const cancels: Array<string | undefined> = [];
  let armed: { run: () => void; delay: number } | undefined;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const bridge = {
    begin: async () => ({ flowId: "flow-4", callbackUrl: "http://127.0.0.1:43213/callback/flow-4" }),
    open: async () => {},
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: () => () => {},
  };
  (globalThis as { setTimeout: unknown }).setTimeout = (run: () => void, delay: number) => {
    armed = { run, delay };
    return { unref: () => {} };
  };
  (globalThis as { clearTimeout: unknown }).clearTimeout = () => undefined;
  try {
    await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
      const flow = startBrowserSignIn((callbackUrl) => callbackUrl);
      await tick();
      assert.ok(armed, "the flow arms a deadline");
      assert.equal(armed.delay, SIGN_IN_DEADLINE_MS);
      armed.run();
      assert.deepEqual(await flow.result, { error: "timeout" });
      assert.deepEqual(cancels, ["flow-4"]);
    });
  } finally {
    (globalThis as { setTimeout: unknown }).setTimeout = originalSetTimeout;
    (globalThis as { clearTimeout: unknown }).clearTimeout = originalClearTimeout;
  }
});

test("cancelling while the shell is still starting its callback closes it too", async () => {
  // `begin()` may resolve after the reader already gave up; the server it
  // creates belongs to no live flow and must not stay listening.
  const cancels: Array<string | undefined> = [];
  let release: (() => void) | undefined;
  const bridge = {
    begin: () => new Promise<{ flowId: string; callbackUrl: string }>((resolve) => {
      release = () => resolve({ flowId: "flow-5", callbackUrl: "http://127.0.0.1:43214/callback/flow-5" });
    }),
    open: async () => {},
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: () => () => {},
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const flow = startBrowserSignIn((callbackUrl) => callbackUrl);
    flow.cancel();
    assert.equal(await flow.result, null);
    assert.deepEqual(cancels, [undefined]);
    release?.();
    await tick();
    await tick();
    assert.deepEqual(cancels, [undefined, "flow-5"]);
  });
});

test("a cancelled flow's late begin and result cannot complete the next flow", async () => {
  const opened: string[] = [];
  const cancels: Array<string | undefined> = [];
  let deliver: Callback | undefined;
  let releaseA: ((value: { flowId: string; callbackUrl: string }) => void) | undefined;
  let begins = 0;
  const bridge = {
    begin: () => {
      begins += 1;
      if (begins === 1) {
        return new Promise<{ flowId: string; callbackUrl: string }>((resolve) => { releaseA = resolve; });
      }
      return Promise.resolve({ flowId: "flow-b", callbackUrl: "http://127.0.0.1:43215/callback/flow-b" });
    },
    open: async (url: string) => { opened.push(url); },
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const a = startBrowserSignIn((callbackUrl) => `sign-in:${callbackUrl}`);
    a.cancel();
    assert.equal(await a.result, null);

    const b = startBrowserSignIn((callbackUrl) => `sign-in:${callbackUrl}`);
    await tick();
    assert.deepEqual(opened, ["sign-in:http://127.0.0.1:43215/callback/flow-b"]);

    // A's begin resolves late: abandoning it must cancel only flow A.
    releaseA?.({ flowId: "flow-a", callbackUrl: "http://127.0.0.1:43215/callback/flow-a" });
    await tick();
    await tick();
    assert.deepEqual(cancels, [undefined, "flow-a"]);

    // A's late ticket is filtered out: it can neither settle B nor clear B's
    // listener, so B's own matching result still completes it.
    deliver?.({ flowId: "flow-a", ticket: "stale-a-ticket" });
    await tick();
    let settled = false;
    void b.result.then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    assert.deepEqual(cancels, [undefined, "flow-a"]);

    deliver?.({ flowId: "flow-b", ticket: "ticket-b" });
    assert.deepEqual(await b.result, { ticket: "ticket-b" });
  });
});

test("a stale flow's result does not disturb the next flow's cancel state", async () => {
  const cancels: Array<string | undefined> = [];
  let deliver: Callback | undefined;
  let begins = 0;
  const bridge = {
    begin: async () => {
      begins += 1;
      return { flowId: `flow-${begins}`, callbackUrl: `http://127.0.0.1:43216/callback/flow-${begins}` };
    },
    open: async () => {},
    cancel: async (flowId?: string) => { cancels.push(flowId); },
    onResult: (callback: Callback) => {
      deliver = callback;
      return () => { if (deliver === callback) deliver = undefined; };
    },
  };
  await withWindow({ sdShell: { accountSignIn: bridge } }, async () => {
    const a = startBrowserSignIn((callbackUrl) => callbackUrl);
    await tick();
    a.cancel();
    assert.equal(await a.result, null);

    const b = startBrowserSignIn((callbackUrl) => callbackUrl);
    await tick();
    // Deliver a stale result for A while B is active; B must remain cancellable.
    deliver?.({ flowId: "flow-1", ticket: "stale-a-ticket" });
    await tick();
    let settled = false;
    void b.result.then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    assert.deepEqual(cancels, ["flow-1"]);

    b.cancel();
    assert.equal(await b.result, null);
    assert.deepEqual(cancels, ["flow-1", "flow-2"]);
  });
});
