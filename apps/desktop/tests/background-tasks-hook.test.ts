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
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { createElement } from "react";

import type { ApiClient } from "../src/api/client.js";
import { BACKGROUND_POLL_MS, useBackgroundTasks, type BackgroundTasksHandle } from "../src/app/use-background-tasks.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

interface RequestRecord {
  init: RequestInit;
  path: string;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function queuedClient(queue: Array<unknown>): { client: ApiClient; calls: RequestRecord[] } {
  const calls: RequestRecord[] = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      calls.push({ init, path });
      const next = queue.shift();
      if (next === undefined) throw new Error(`unexpected request: ${path}`);
      if (next instanceof Error) throw next;
      return await next;
    },
  } as unknown as ApiClient;
  return { calls, client };
}

function clock(): {
  delays: () => number[];
  fire: (delay: number) => Promise<void>;
  restore: () => void;
} {
  const armed = new Map<number, { callback: () => void; delay: number }>();
  let nextId = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    const id = nextId;
    nextId += 1;
    armed.set(id, { callback, delay: delay ?? 0 });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    armed.delete(id);
  }) as unknown as typeof clearTimeout;
  return {
    delays: () => [...armed.values()].map((entry) => entry.delay),
    fire: async (delay: number) => {
      const entry = [...armed.entries()].find(([, value]) => value.delay === delay);
      assert.ok(entry, `a poll was armed at ${delay} ms (armed: ${[...armed.values()].map((value) => value.delay).join(", ")})`);
      armed.delete(entry[0]);
      await act(async () => {
        entry[1].callback();
        for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
      });
    },
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

function Harness({ api, onHandle, sessionId }: {
  api: ApiClient;
  onHandle: (value: BackgroundTasksHandle) => void;
  sessionId: string | null;
}) {
  onHandle(useBackgroundTasks(api, sessionId ?? undefined));
  return null;
}

async function flush(): Promise<void> {
  for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
}

async function mount(
  api: ApiClient,
  onHandle: (value: BackgroundTasksHandle) => void,
  sessionId: string | null = "s1",
): Promise<ReactTestRenderer> {
  return await act(async () => {
    const renderer = create(createElement(Harness, { api, onHandle, sessionId }));
    await flush();
    return renderer;
  });
}

const runningTask = {
  actions: ["stop"],
  detailRef: { id: "e1", kind: "evolve" },
  id: "e1",
  kind: "evolve",
  startedAt: "2026-01-01T00:00:00.000Z",
  status: "running",
  summary: "第 1/10 代",
  title: "evolve 搜索",
};

const list = (tasks: unknown[], active: number) => ({
  counts: { active, blocked: 0, completed: tasks.length - active, paused: 0 },
  tasks,
});

test("the hook reads the session's tasks, polls at two seconds and survives a failed read", async () => {
  const timers = clock();
  try {
    const { client, calls } = queuedClient([
      list([runningTask], 1),
      new Error("proxy hiccup"),
      list([{ ...runningTask, status: "completed", actions: [] }], 0),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, "/api/sessions/s1/background-tasks");
    assert.equal(latest?.tasks[0]?.title, "evolve 搜索");
    assert.equal(latest?.counts.active, 1);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS]);

    await timers.fire(BACKGROUND_POLL_MS);
    assert.equal(calls.length, 2);
    assert.equal(latest?.tasks[0]?.title, "evolve 搜索", "a failed read keeps the last good list");
    assert.equal(latest?.counts.active, 1);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS], "the poll re-arms after a failure");

    await timers.fire(BACKGROUND_POLL_MS);
    assert.equal(calls.length, 3);
    assert.equal(latest?.tasks[0]?.status, "completed");
    assert.equal(latest?.counts.active, 0);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS], "polling continues while the session is open");
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("a failed first read stays quiet and the next poll fills the list", async () => {
  const timers = clock();
  try {
    const { client } = queuedClient([
      new Error("not ready"),
      list([runningTask], 1),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });
    assert.deepEqual(latest?.tasks, []);
    assert.equal(latest?.counts.active, 0);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS]);
    await timers.fire(BACKGROUND_POLL_MS);
    assert.equal(latest?.tasks.length, 1);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("an action posts to the unified route, holds the task pending and refreshes immediately", async () => {
  const timers = clock();
  try {
    const post = deferred<{ task: unknown }>();
    const after = { ...runningTask, actions: ["pause", "stop"], kind: "idea", status: "paused", title: "研究" };
    const { client, calls } = queuedClient([
      list([{ ...runningTask, kind: "idea", actions: ["pause", "stop"], title: "研究" }], 1),
      post.promise,
      list([after], 1),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });

    let resultPromise: Promise<{ ok: boolean; error?: string }> | undefined;
    await act(async () => {
      resultPromise = latest!.act("idea", "e1", "pause");
      await flush();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.path, "/api/sessions/s1/background-tasks/idea/e1/actions/pause");
    assert.equal(calls[1]!.init.method, "POST");
    assert.ok(latest?.pending.has("idea:e1"), "the task is pending until the action answers");

    await act(async () => {
      post.resolve({ task: after });
      await flush();
    });
    const result = await resultPromise!;
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 3, "an action triggers an immediate re-read");
    assert.equal(calls[2]!.path, "/api/sessions/s1/background-tasks");
    assert.equal(latest?.tasks[0]?.status, "paused");
    assert.equal(latest?.pending.size, 0);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS]);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("a refused action resolves the server's explanation and still refreshes", async () => {
  const timers = clock();
  try {
    const { client, calls } = queuedClient([
      list([runningTask], 1),
      new Error("Cannot stop this task (409)"),
      list([runningTask], 1),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });
    let result: { ok: boolean; error?: string } | undefined;
    await act(async () => {
      result = await latest!.act("evolve", "e1", "stop");
      await flush();
    });
    assert.equal(result?.ok, false);
    assert.match(result?.error ?? "", /Cannot stop this task/u);
    assert.equal(calls[1]!.init.method, "POST");
    assert.equal(calls[2]!.path, "/api/sessions/s1/background-tasks", "the list is re-read after a refusal");
    assert.equal(latest?.pending.size, 0);
    assert.equal(latest?.tasks.length, 1);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("no session means no request", async () => {
  const timers = clock();
  try {
    const { client, calls } = queuedClient([]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; }, null);
    assert.equal(calls.length, 0);
    assert.deepEqual(latest?.tasks, []);
    assert.equal(latest?.counts.active, 0);
    assert.deepEqual(timers.delays(), []);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});
