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
import { useWorkspace } from "../src/app/use-workspace.js";
import { setLanguage } from "../src/text.js";

const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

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

const TURN = [
  'id: 1\ndata: {"type":"run.queued","run":{"id":"r1","status":"queued"}}\n\n',
  'id: 2\ndata: {"type":"run.started","runId":"r1","model":{"name":"m"},"settings":{}}\n\n',
  'id: 3\ndata: {"type":"run.completed","message":{"id":"a1","role":"assistant","content":"ok"}}\n\n',
  'id: 4\ndata: {"type":"run.status","status":"completed","run":{"id":"r1","status":"completed"}}\n\n',
];

/** A backend that records every message body and lets the Session read settle. */
function fakeBackend() {
  const reads: Array<(value: unknown) => void> = [];
  const bodies: Array<Record<string, unknown>> = [];
  const client = {
    token: "",
    request: (path: string) => {
      if (path.endsWith("/runs")) return Promise.resolve([]);
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const read = deferred<unknown>();
        reads.push(read.resolve);
        return read.promise;
      }
      return Promise.reject(new Error(`unexpected ${path}`));
    },
    fetchStream: (_path: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Promise.resolve(new Response(TURN.join("")));
    },
  };
  return { client: client as unknown as ApiClient, reads, bodies };
}

async function mount(client: ApiClient) {
  let handle: ReturnType<typeof useWorkspace> | undefined;

  function Harness(props: { client: ApiClient }) {
    handle = useWorkspace(props.client, () => {});
    return null;
  }

  await act(async () => {
    create(createElement(Harness, { client }));
  });
  assert.ok(handle !== undefined);
  return () => {
    assert.ok(handle !== undefined);
    return handle;
  };
}

async function openSession(workspace: () => ReturnType<typeof useWorkspace>, backend: ReturnType<typeof fakeBackend>) {
  const opened = workspace().actions.openSession("s");
  await act(async () => {
    await tick();
    for (const land of backend.reads.splice(0)) land(detail());
    await opened;
  });
  assert.equal(workspace().state.sessionId, "s");
}

async function send(workspace: () => ReturnType<typeof useWorkspace>, backend: ReturnType<typeof fakeBackend>, text: string) {
  let sending: Promise<void> = Promise.resolve();
  await act(async () => {
    sending = workspace().actions.send(text);
    await tick();
  });
  await act(async () => {
    for (const land of backend.reads.splice(0)) land(detail());
    await sending;
  });
}

test("sent messages carry the desktop interface language as uiLocale", async () => {
  setLanguage("zh-CN");
  try {
    const backend = fakeBackend();
    const workspace = await mount(backend.client);
    await openSession(workspace, backend);

    await send(workspace, backend, "用中文写一份报告");
    setLanguage("en");
    await send(workspace, backend, "Write a report");

    assert.equal(backend.bodies.length, 2);
    assert.equal(backend.bodies[0]?.uiLocale, "zh-CN");
    assert.equal(backend.bodies[0]?.content, "用中文写一份报告");
    assert.equal(backend.bodies[1]?.uiLocale, "en");
    assert.equal(backend.bodies[1]?.content, "Write a report");
  } finally {
    setLanguage("zh-CN");
  }
});
