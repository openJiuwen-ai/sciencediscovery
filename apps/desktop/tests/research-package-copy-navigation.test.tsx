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

/**
 * A continuation poll belongs to the imported snapshot that started it, not to
 * whichever Session the reader has open when the poll settles (#3102).
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import type { SessionDetail } from "../src/api/types.js";
import { act, create } from "./support/dom-renderer.js";

const t = TEXT.researchPackage;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stubDocument(): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    activeElement: null,
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener: () => undefined,
  };
  return () => { globals.document = previous; };
}

function detail(id: string): SessionDetail {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    projectId: "p1",
    title: id,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as SessionDetail;
}

function importedSnapshot(id: string): SessionDetail {
  return {
    ...detail(id),
    researchSnapshot: {
      createdAt: "2026-01-01T00:00:00.000Z",
      operationId: "op1",
      packageChecksum: "sha256:abc",
      role: "imported_snapshot",
      sessionIds: [id],
      state: "ready",
      continuationAvailable: true,
    },
  } as unknown as SessionDetail;
}

/** Answers the continuation start and its poll; `read` decides when the poll
 *  sees the copy as ready, and `options` can make the start itself finish ready
 *  or block on a gate. */
function copyClient(
  sourceId: string,
  read: { state: "copying" | "ready" },
  options: { failStarts?: number; startReady?: boolean; startGate?: Promise<void> } = {},
) {
  const calls: string[] = [];
  const startRequestIds: string[] = [];
  let startAttempts = 0;
  const client = {
    request: async (path: string, init?: { method?: string; body?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method === "POST" && path === `/api/sessions/${sourceId}/research-continuations`) {
        startAttempts += 1;
        const requestId = JSON.parse(String(init.body ?? "{}")).requestId as string | undefined;
        if (requestId) startRequestIds.push(requestId);
        if (options.failStarts && startAttempts <= options.failStarts) throw new Error("continuation start failed");
        if (options.startGate) await options.startGate;
        return {
          createdAt: "2026-01-01T00:00:00.000Z",
          ...(options.startReady ? { entrySessionId: "entry-1" } : {}),
          id: "op-1",
          sourceSessionId: sourceId,
          state: options.startReady ? "ready" : "copying",
        };
      }
      if (path === `/api/sessions/${sourceId}/research-continuations/op-1`) {
        return {
          createdAt: "2026-01-01T00:00:00.000Z",
          entrySessionId: read.state === "ready" ? "entry-1" : undefined,
          id: "op-1",
          sourceSessionId: sourceId,
          state: read.state,
        };
      }
      return {};
    },
  };
  return { calls, client: client as never, startRequestIds };
}

async function flushPromises(rounds = 12): Promise<void> {
  await act(async () => { for (let round = 0; round < rounds; round += 1) await Promise.resolve(); });
}

async function startContinuation(view: ReturnType<typeof create>): Promise<void> {
  const button = view.root.findAllByType("button").find((node) => node.props.children === t.continue);
  assert.ok(button, "the imported snapshot offers 继续聊天");
  await act(async () => {
    (button.props.onClick as () => void)();
    for (let round = 0; round < 12; round += 1) await Promise.resolve();
  });
}

test("a late continuation poll refreshes the list without navigating away from the opened Session (#3102)", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const read = { state: "copying" as "copying" | "ready" };
  const { calls, client } = copyClient("source-1", read);
  const opened: string[] = [];
  let refreshed = 0;
  let view!: ReturnType<typeof create>;
  const element = (current: SessionDetail) => React.createElement(ResearchPackage, {
    client,
    detail: current,
    onOpen: (id: string) => { opened.push(id); },
    onRefresh: async () => { refreshed += 1; },
    projects: [],
  });
  try {
    await act(async () => { view = create(element(importedSnapshot("source-1"))); });
    await flushPromises();
    await startContinuation(view);

    // The user opens another Session while the continuation is still copying.
    await act(async () => { view.update(element(detail("opened-1"))); });
    await flushPromises();

    read.state = "ready";
    await act(async () => { context.mock.timers.tick(1_000); });
    await flushPromises(20);

    assert.equal(calls.filter((call) => call === "GET /api/sessions/source-1/research-continuations/op-1").length, 1,
      "the poll read the finished operation");
    assert.equal(refreshed, 1, "the finished copy still refreshes the session list");
    assert.deepEqual(opened, [], "the late poll must not navigate away from the Session the user opened");
  } finally {
    act(() => { view?.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("a continuation poll still opens the copy when the reader stays on the imported snapshot", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const read = { state: "copying" as "copying" | "ready" };
  const { client } = copyClient("source-1", read);
  const opened: string[] = [];
  let refreshed = 0;
  let view!: ReturnType<typeof create>;
  const element = React.createElement(ResearchPackage, {
    client,
    detail: importedSnapshot("source-1"),
    onOpen: (id: string) => { opened.push(id); },
    onRefresh: async () => { refreshed += 1; },
    projects: [],
  });
  try {
    await act(async () => { view = create(element); });
    await flushPromises();
    await startContinuation(view);

    read.state = "ready";
    await act(async () => { context.mock.timers.tick(1_000); });
    await flushPromises(20);

    assert.equal(refreshed, 1, "the finished copy refreshes the session list");
    assert.deepEqual(opened, ["entry-1"], "the finished continuation opens its copy for the reader still on the snapshot");
  } finally {
    act(() => { view?.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("a continuation start that finishes ready after a session switch refreshes the list without navigating", async () => {
  const restoreDocument = stubDocument();
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  const { calls, client } = copyClient("source-1", { state: "copying" }, { startGate, startReady: true });
  const opened: string[] = [];
  let refreshed = 0;
  let view!: ReturnType<typeof create>;
  const element = (current: SessionDetail) => React.createElement(ResearchPackage, {
    client,
    detail: current,
    onOpen: (id: string) => { opened.push(id); },
    onRefresh: async () => { refreshed += 1; },
    projects: [],
  });
  try {
    await act(async () => { view = create(element(importedSnapshot("source-1"))); });
    await flushPromises();
    await startContinuation(view);

    // The user opens another Session while the continuation start is in flight.
    await act(async () => { view.update(element(detail("opened-1"))); });
    await flushPromises();

    await act(async () => { releaseStart(); });
    await flushPromises(20);

    assert.ok(calls.includes("POST /api/sessions/source-1/research-continuations"), "the start request was made");
    assert.equal(refreshed, 1, "the finished start still refreshes the session list");
    assert.deepEqual(opened, [], "the late start completion must not navigate away from the Session the user opened");
  } finally {
    act(() => { view?.unmount(); });
    restoreDocument();
  }
});

test("a continuation start that finishes ready for the reader still on the snapshot opens the copy", async () => {
  const restoreDocument = stubDocument();
  const { calls, client } = copyClient("source-1", { state: "copying" }, { startReady: true });
  const opened: string[] = [];
  let refreshed = 0;
  let view!: ReturnType<typeof create>;
  const element = React.createElement(ResearchPackage, {
    client,
    detail: importedSnapshot("source-1"),
    onOpen: (id: string) => { opened.push(id); },
    onRefresh: async () => { refreshed += 1; },
    projects: [],
  });
  try {
    await act(async () => { view = create(element); });
    await flushPromises();
    await startContinuation(view);
    await flushPromises(20);

    assert.ok(calls.includes("POST /api/sessions/source-1/research-continuations"), "the start request was made");
    assert.equal(refreshed, 1, "the finished start refreshes the session list");
    assert.deepEqual(opened, ["entry-1"], "the finished start opens its copy for the reader still on the snapshot");
  } finally {
    act(() => { view?.unmount(); });
    restoreDocument();
  }
});

test("a retried continuation start that returns ready after a session switch refreshes the list without navigating", async () => {
  const restoreDocument = stubDocument();
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  const { client, startRequestIds } = copyClient("source-1", { state: "copying" }, {
    failStarts: 1,
    startGate,
    startReady: true,
  });
  const opened: string[] = [];
  let refreshed = 0;
  let view!: ReturnType<typeof create>;
  const element = (current: SessionDetail) => React.createElement(ResearchPackage, {
    client,
    detail: current,
    onOpen: (id: string) => { opened.push(id); },
    onRefresh: async () => { refreshed += 1; },
    projects: [],
  });
  try {
    await act(async () => { view = create(element(importedSnapshot("source-1"))); });
    await flushPromises();
    await startContinuation(view);
    await flushPromises();
    assert.equal(startRequestIds.length, 1, "the first start attempt was sent");

    // The retry reuses the same requestId and is still in flight when the reader switches away.
    await startContinuation(view);
    await flushPromises();
    await act(async () => { view.update(element(detail("opened-1"))); });
    await flushPromises();

    await act(async () => { releaseStart(); });
    await flushPromises(20);

    assert.equal(startRequestIds.length, 2, "the UI retried the start");
    assert.equal(startRequestIds[0], startRequestIds[1], "the retry reuses the requestId");
    assert.equal(refreshed, 1, "the retried start still refreshes the session list");
    assert.deepEqual(opened, [], "the retry-ready completion must not navigate away from the Session the user opened");
  } finally {
    act(() => { view?.unmount(); });
    restoreDocument();
  }
});
