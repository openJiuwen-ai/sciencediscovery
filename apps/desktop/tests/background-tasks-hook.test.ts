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
import {
  BACKGROUND_POLL_MS,
  useBackgroundTasks,
  type BackgroundTasksHandle,
} from "../src/app/use-background-tasks.js";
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

const doneTask = {
  ...runningTask,
  actions: [],
  status: "completed",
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
      list([doneTask], 0),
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

test("stopping posts to the action route, holds the task pending and refreshes immediately", async () => {
  const timers = clock();
  try {
    const post = deferred<{ task: unknown }>();
    const { client, calls } = queuedClient([
      list([runningTask], 1),
      post.promise,
      list([doneTask], 0),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });

    let resultPromise: Promise<{ ok: boolean; error?: string }> | undefined;
    await act(async () => {
      resultPromise = latest!.stop("evolve", "e1");
      await flush();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.path, "/api/sessions/s1/background-tasks/evolve/e1/actions/stop");
    assert.equal(calls[1]!.init.method, "POST");
    assert.ok(latest?.pending.has("evolve:e1"), "the task is pending until the stop answers");

    await act(async () => {
      post.resolve({ task: doneTask });
      await flush();
    });
    const result = await resultPromise!;
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 3, "a stop triggers an immediate re-read");
    assert.equal(calls[2]!.path, "/api/sessions/s1/background-tasks");
    assert.equal(latest?.tasks[0]?.status, "completed");
    assert.equal(latest?.pending.size, 0);
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS]);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("a refused stop resolves the server's explanation and still refreshes", async () => {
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
      result = await latest!.stop("evolve", "e1");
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

test("switching sessions drops the previous list before the new session answers", async () => {
  const timers = clock();
  try {
    const second = deferred<unknown>();
    const { client, calls } = queuedClient([
      list([runningTask], 1),
      second.promise,
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; }, "s1");
    assert.equal(latest?.tasks.length, 1);

    await act(async () => {
      renderer.update(createElement(Harness, { api: client, onHandle: (value: BackgroundTasksHandle) => { latest = value; }, sessionId: "s2" }));
      await flush();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.path, "/api/sessions/s2/background-tasks");
    assert.deepEqual(latest?.tasks, [], "the previous session's tasks are not shown under the new session");

    await act(async () => {
      second.resolve(list([doneTask], 0));
      await flush();
    });
    assert.equal(latest?.tasks[0]?.status, "completed");
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("a hidden window stops polling, and becoming visible reads once", async () => {
  const listeners = new Set<() => void>();
  let visibility: "hidden" | "visible" = "hidden";
  const previousDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    addEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.add(listener);
    },
    get visibilityState() {
      return visibility;
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.delete(listener);
    },
  };
  const timers = clock();
  try {
    const { client, calls } = queuedClient([
      list([runningTask], 1),
      list([runningTask], 1),
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; });
    assert.equal(latest?.tasks.length, 1);
    assert.equal(calls.length, 1, "the initial read still answers the open session");
    assert.deepEqual(timers.delays(), [], "nothing is polled while nobody can see it");

    await act(async () => {
      visibility = "visible";
      for (const listener of [...listeners]) await listener();
      await flush();
    });
    assert.equal(calls.length, 2, "coming back reads once immediately");
    assert.deepEqual(timers.delays(), [BACKGROUND_POLL_MS]);

    await act(async () => {
      visibility = "hidden";
      for (const listener of [...listeners]) await listener();
      await flush();
    });
    assert.deepEqual(timers.delays(), [], "hiding clears the pending poll");

    await act(async () => { renderer.unmount(); });
    assert.equal(listeners.size, 0, "the visibility listener is removed with the hook");
  } finally {
    timers.restore();
    (globalThis as { document?: unknown }).document = previousDocument;
  }
});


test("C6: a late list response from the previous Session never overwrites the current Session", async () => {
  const timers = clock();
  try {
    const first = deferred<unknown>();
    const second = list([doneTask], 0);
    const { client, calls } = queuedClient([first.promise, second]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; }, "s1");
    assert.equal(latest?.tasks.length, 0, "the first Session is still waiting for its response");
    await act(async () => {
      renderer.update(createElement(Harness, { api: client, onHandle: (value: BackgroundTasksHandle) => { latest = value; }, sessionId: "s2" }));
      await flush();
    });
    assert.equal(calls.length, 2);
    assert.equal(latest?.tasks[0]?.id, "e1");
    await act(async () => {
      first.resolve(list([runningTask], 1));
      await flush();
    });
    assert.equal(latest?.tasks[0]?.status, "completed", "the late s1 response is discarded");
    assert.equal(latest?.counts.active, 0);
    assert.equal(calls.length, 2, "the late s1 answer triggers no extra request or poll for s2");
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});

test("C6: a stop finishing after a Session switch does not refresh or mark the new Session's rows", async () => {
  const timers = clock();
  try {
    const stop = deferred<unknown>();
    const { client, calls } = queuedClient([
      list([runningTask], 1),          // s1 initial read
      stop.promise,                    // s1 stop
      list([doneTask], 0),             // s2 read
    ]);
    let latest: BackgroundTasksHandle | undefined;
    const renderer = await mount(client, (value) => { latest = value; }, "s1");
    let stopping: Promise<{ ok: boolean; error?: string }> | undefined;
    await act(async () => {
      stopping = latest!.stop("evolve", "e1");
      await flush();
    });
    assert.ok(latest?.pending.has("evolve:e1"));
    await act(async () => {
      renderer.update(createElement(Harness, { api: client, onHandle: (value: BackgroundTasksHandle) => { latest = value; }, sessionId: "s2" }));
      await flush();
    });
    assert.equal(calls.length, 3);
    assert.equal(latest?.pending.size, 0, "the new Session starts with no pending rows from the old one");
    await act(async () => {
      stop.resolve({ task: doneTask });
      await flush();
    });
    const result = await stopping!;
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 3, "the old stop does not re-read the new Session");
    assert.equal(latest?.tasks[0]?.status, "completed");
    assert.equal(latest?.pending.size, 0);
    await act(async () => { renderer.unmount(); });
  } finally {
    timers.restore();
  }
});
