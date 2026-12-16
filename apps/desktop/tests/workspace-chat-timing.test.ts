// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createElement } from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import type { ChatTimingLine } from "../src/app/chat-timing.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { CHAT_TIMING_STORAGE_KEY } from "../src/state/storage.js";

// The app's toasts arm a `window.setTimeout`, and `act` needs telling that it
// is what flushes effects here: neither exists in this process, which is a
// node test rather than a browser one.
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** Enough microtasks and macrotasks for the stream of one turn to be read. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function detail() {
  return {
    archivedAt: undefined,
    id: "s",
    messages: [],
    modelId: "m",
    projectId: "p",
  } as never;
}

/** One short answer, as the service streams it: the run is queued and
 *  started, two text frames arrive, and the persisted message replaces them. */
const TURN = [
  'id: 1\ndata: {"type":"run.queued","run":{"id":"r1","status":"queued"}}\n\n',
  'id: 2\ndata: {"type":"run.started","runId":"r1","model":{"name":"m"},"settings":{}}\n\n',
  'id: 3\ndata: {"type":"assistant.delta","delta":"你"}\n\n',
  'id: 4\ndata: {"type":"assistant.delta","delta":"好"}\n\n',
  'id: 5\ndata: {"type":"assistant.response.settled","responseId":"response-1","turn":1}\n\n',
  'id: 6\ndata: {"type":"run.completed","message":{"id":"a1","role":"assistant","content":"你好"}}\n\n',
  'id: 7\ndata: {"type":"run.status","status":"completed","run":{"id":"r1","status":"completed"}}\n\n',
];

/**
 * A backend that answers only what a turn needs, and holds each session read
 * so the case can land it.
 *
 * `token` is empty on purpose: that is what keeps `useWorkspace` from booting
 * (the credential gate has nothing to check), so the case drives the actions
 * directly.
 */
function fakeBackend() {
  /** Resolve functions for the session reads, in the order they were made. */
  const reads: Array<(value: unknown) => void> = [];
  const client = {
    token: "",
    request: (path: string) => {
      if (path.endsWith("/runs")) return Promise.resolve([]);
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const read = deferred<unknown>();
        reads.push(read.resolve);
        return read.promise;
      }
      // The panel and the sidebar are beside the point here; both paths
      // tolerate a failed read.
      return Promise.reject(new Error(`unexpected ${path}`));
    },
    fetchStream: () => Promise.resolve(new Response(TURN.join(""))),
  };
  return { client: client as unknown as ApiClient, reads };
}

/**
 * What a browser supplies to the timing and nowhere else here: the stored
 * switch, frames to run when the case chooses, and the console the records
 * are written to. Restored afterwards, because other files share the process.
 */
function browser(stored: string | null) {
  const before = {
    info: console.info,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    requestAnimationFrame: Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame"),
  };
  const frames: Array<() => void> = [];
  const lines: string[] = [];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => (key === CHAT_TIMING_STORAGE_KEY ? stored : null) },
    writable: true,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (callback: () => void) => {
      frames.push(callback);
    },
    writable: true,
  });
  console.info = (message: unknown) => {
    lines.push(String(message));
  };
  return {
    frames,
    lines,
    restore: () => {
      console.info = before.info;
      for (const name of ["requestAnimationFrame", "localStorage"] as const) {
        const descriptor = before[name];
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    },
  };
}

/** Mount the workspace and hand back a reader for its latest render: the
 *  hook returns a new object every render, so one render's copy goes stale. */
async function mount(client: ApiClient) {
  let handle: ReturnType<typeof useWorkspace> | undefined;
  let unmount = () => {};

  function Harness(props: { client: ApiClient }) {
    handle = useWorkspace(props.client, () => {});
    return null;
  }

  await act(async () => {
    const tree = create(createElement(Harness, { client }));
    unmount = () => tree.unmount();
  });
  assert.ok(handle !== undefined);
  return Object.assign(() => {
    assert.ok(handle !== undefined);
    return handle;
  }, { unmount });
}

/** Send one message into the open Session and let the whole turn finish. */
async function sendTurn(workspace: () => ReturnType<typeof useWorkspace>, backend: ReturnType<typeof fakeBackend>) {
  let sending: Promise<void> = Promise.resolve();
  await act(async () => {
    sending = workspace().actions.send("你好");
    await tick();
  });
  // The stream has ended and the settle is reading the Session back.
  await act(async () => {
    for (const land of backend.reads.splice(0)) land(detail());
    await sending;
  });
}

/** Open a Session the backend already has. */
async function openSession(workspace: () => ReturnType<typeof useWorkspace>, backend: ReturnType<typeof fakeBackend>) {
  const opened = workspace().actions.openSession("s");
  await act(async () => {
    await tick();
    for (const land of backend.reads.splice(0)) land(detail());
    await opened;
  });
  assert.equal(workspace().state.sessionId, "s");
}

const records = (lines: string[]) => lines
  .filter((line) => line.startsWith("[chat.timing] "))
  .map((line) => JSON.parse(line.slice("[chat.timing] ".length)) as ChatTimingLine);

test("a turn records each phase from the send to the settled transcript", async () => {
  const page = browser("1");
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);

    await sendTurn(workspace, backend);
    const traced = records(page.lines);
    // What reached this window, in the order it arrived. Nothing is on screen
    // yet as far as the records say: a paint is recorded by its frame.
    assert.deepEqual(traced.map((line) => line.phase), [
      "send",
      "session",
      "request",
      "response",
      "first_event",
      "run.queued",
      "run.started",
      "first_text",
      "reply_end",
      "run.completed",
      "stream_end",
      "settled",
    ]);

    // The ids are attached from the record that learns them, and not before.
    const byPhase = new Map(traced.map((line) => [line.phase, line]));
    assert.equal(byPhase.get("session")?.sessionId, "s");
    assert.equal(byPhase.get("request")?.runId, undefined);
    assert.equal(byPhase.get("run.queued")?.runId, "r1");
    assert.equal(byPhase.get("settled")?.sessionId, "s");
    assert.equal(byPhase.get("settled")?.runId, "r1");
    assert.equal(new Set(traced.map((line) => line.seq)).size, 1, "one turn, one number");
    // Nothing is on screen as far as the records say until a frame has run.
    assert.deepEqual(traced.filter((line) => line.phase.endsWith("_paint")), []);

    await act(async () => {
      for (const frame of page.frames.splice(0)) frame();
    });
    const painted = records(page.lines).filter((line) => line.phase.endsWith("_paint"));
    assert.deepEqual(painted.map((line) => line.phase), ["first_text_paint", "completed_paint"]);
    assert.equal(workspace().state.running, false, "the turn ended");

    // Every record of the turn times the same clock: none of them is earlier
    // than the one written before it.
    const sincePress = records(page.lines).map((line) => line.sincePressMs);
    assert.deepEqual(sincePress, [...sincePress].sort((left, right) => left - right));
  } finally {
    page.restore();
  }
});

test("nothing is written while the switch is unset", async () => {
  const page = browser(null);
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);

    await sendTurn(workspace, backend);
    await act(async () => {
      for (const frame of page.frames.splice(0)) frame();
    });
    // The turn ran to its end all the same: the composer is free again and
    // the sent message is no longer pending.
    assert.equal(workspace().state.running, false);
    assert.equal(workspace().state.pendingMessage, undefined);
    assert.deepEqual(records(page.lines), []);
  } finally {
    page.restore();
  }
});

test("leaving the session discards paint records queued for its old reply", async () => {
  const page = browser("1");
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);
    await sendTurn(workspace, backend);
    assert.ok(page.frames.length > 0);
    await act(async () => { workspace().actions.startDraft(); });
    assert.equal(workspace().state.sessionId, undefined);
    await act(async () => {
      for (const frame of page.frames.splice(0)) frame();
    });
    assert.deepEqual(records(page.lines).filter(line => line.phase.endsWith("_paint")), []);
  } finally {
    page.restore();
  }
});

test("a new send supersedes the previous turn's pending paint records", async () => {
  const page = browser("1");
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);
    await sendTurn(workspace, backend);
    await sendTurn(workspace, backend);
    const latest = records(page.lines).findLast(line => line.phase === "send")?.seq;
    await act(async () => {
      for (const frame of page.frames.splice(0)) frame();
    });
    const painted = records(page.lines).filter(line => line.phase.endsWith("_paint"));
    assert.deepEqual(painted.map(line => line.phase), ["first_text_paint", "completed_paint"]);
    assert.ok(painted.every(line => line.seq === latest));
  } finally {
    page.restore();
  }
});

test("unmounting discards pending paint records", async () => {
  const page = browser("1");
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);
    await sendTurn(workspace, backend);
    await act(async () => { workspace.unmount(); });
    await act(async () => {
      for (const frame of page.frames.splice(0)) frame();
    });
    assert.deepEqual(records(page.lines).filter(line => line.phase.endsWith("_paint")), []);
  } finally {
    page.restore();
  }
});
