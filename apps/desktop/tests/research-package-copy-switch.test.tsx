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
 * ResearchPackage stays mounted while App swaps `detail`. A copy started on
 * snapshot A must not navigate, block, or paint A's error after the user has
 * opened session B. The branch dialog is a separate entry from 继续聊天.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import { TEXT, setLanguage } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.researchPackage;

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

async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const snapshot = {
  operationId: "op",
  packageChecksum: "sum",
  role: "imported_snapshot",
  state: "ready",
  sessionIds: ["A"],
  createdAt: "2026-12-01T00:00:00.000Z",
  continuationAvailable: true,
};

function snapshotDetail(id: string) {
  return {
    id,
    title: `Snapshot ${id}`,
    projectId: "p1",
    messages: [],
    researchSnapshot: { ...snapshot, sessionIds: [id] },
  };
}

function liveDetail(id: string) {
  return { id, title: `Session ${id}`, projectId: "p1", messages: [{ id: "m1" }] };
}

function copyingOp(sourceSessionId: string) {
  return { id: "copy-1", sourceSessionId, state: "copying" as const, createdAt: "now" };
}

function readyOp(sourceSessionId: string, entrySessionId: string) {
  return { id: "copy-1", sourceSessionId, state: "ready" as const, createdAt: "now", entrySessionId };
}

const projects = [{
  id: "p1",
  name: "Inbox",
  createdAt: "2026-12-22T00:00:00.000Z",
  remoteRunnerHostIds: [],
  settingsOverrides: {},
}];

function continueButton(view: ReturnType<typeof create>) {
  return view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.continue)[0];
}

function markup(view: ReturnType<typeof create>) {
  return JSON.stringify(view.toJSON());
}

test("switching away while startCopy is in flight does not open A's copy or block B", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const start = deferred<ReturnType<typeof readyOp>>();
  const opened: string[] = [];
  let refreshes = 0;
  const starts: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/research-continuations")) {
        starts.push(path);
        return start.promise;
      }
      if (path.startsWith("/api/sessions/")) return snapshotDetail("A");
      return {};
    },
  } as never;

  function Harness({ detail }: { detail: ReturnType<typeof snapshotDetail> | ReturnType<typeof liveDetail> }) {
    return React.createElement(ResearchPackage, {
      client,
      detail: detail as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => { refreshes += 1; },
      projects,
      request: undefined,
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { detail: snapshotDetail("A") })); });
  try {
    await settle();
    const button = continueButton(view);
    assert.ok(button, "snapshot A shows 继续聊天");
    await act(async () => { (button!.props.onClick as () => void)(); });
    await settle();
    assert.equal(starts.length, 1);

    act(() => { view.update(React.createElement(Harness, { detail: snapshotDetail("B") })); });
    await settle();
    const buttonB = continueButton(view);
    assert.ok(buttonB, "snapshot B still shows 继续聊天");
    assert.equal(buttonB!.props.disabled, false, "A's in-flight copy must not disable B");

    await act(async () => { start.resolve(readyOp("A", "copy-A")); await Promise.resolve(); });
    await settle();
    assert.deepEqual(opened, [], "late startCopy must not navigate away from B");
    assert.equal(refreshes, 1, "the background copy still refreshes the session list");
    assert.equal(markup(view).includes("A-copy-failed"), false);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("switching away during copy polling does not open A's copy", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const poll = deferred<ReturnType<typeof readyOp>>();
  const opened: string[] = [];
  let refreshes = 0;
  const reads: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/research-continuations")) return copyingOp("A");
      if (path.includes("/research-continuations/")) {
        reads.push(path);
        return poll.promise;
      }
      if (path.startsWith("/api/sessions/")) return snapshotDetail("A");
      return {};
    },
  } as never;

  function Harness({ detail }: { detail: ReturnType<typeof snapshotDetail> }) {
    return React.createElement(ResearchPackage, {
      client,
      detail: detail as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => { refreshes += 1; },
      projects,
      request: undefined,
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { detail: snapshotDetail("A") })); });
  try {
    await settle();
    await act(async () => { (continueButton(view)!.props.onClick as () => void)(); });
    await settle();
    assert.equal(markup(view).includes(t.copying), true, "A shows the copying status");

    act(() => { view.update(React.createElement(Harness, { detail: snapshotDetail("B") })); });
    await settle();
    assert.equal(continueButton(view)!.props.disabled, false, "B's 继续聊天 stays available while A polls");
    assert.equal(markup(view).includes(t.copying), false, "A's copying line does not follow the user onto B");

    await act(async () => { context.mock.timers.tick(1000); await Promise.resolve(); });
    await settle();
    assert.equal(reads.length, 1, "the background poll still runs after the switch");
    await act(async () => { poll.resolve(readyOp("A", "copy-A")); await Promise.resolve(); });
    await settle();
    assert.deepEqual(opened, [], "a poll that finishes on B must not open A's copy");
    assert.equal(refreshes, 1);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("switching away after ready while onRefresh is pending does not open A's copy", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const refresh = deferred<void>();
  const opened: string[] = [];
  let refreshes = 0;
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/research-continuations")) return readyOp("A", "copy-A");
      if (path.startsWith("/api/sessions/")) return snapshotDetail("A");
      return {};
    },
  } as never;

  function Harness({ detail }: { detail: ReturnType<typeof snapshotDetail> | ReturnType<typeof liveDetail> }) {
    return React.createElement(ResearchPackage, {
      client,
      detail: detail as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => { refreshes += 1; await refresh.promise; },
      projects,
      request: undefined,
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { detail: snapshotDetail("A") })); });
  try {
    await settle();
    await act(async () => { (continueButton(view)!.props.onClick as () => void)(); });
    await settle();
    assert.equal(refreshes, 1);
    assert.deepEqual(opened, [], "navigation waits for onRefresh");

    act(() => { view.update(React.createElement(Harness, { detail: liveDetail("B") })); });
    await settle();
    await act(async () => { refresh.resolve(); await Promise.resolve(); });
    await settle();
    assert.deepEqual(opened, [], "finishing onRefresh on B must not open A's copy");
    assert.equal(markup(view).includes(t.readOnlyTitle), false, "B is a live session, not A's snapshot strip");
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("a startCopy failure after switching does not paint A's error on B", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const start = deferred<ReturnType<typeof readyOp>>();
  const opened: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/research-continuations")) return start.promise;
      if (path.startsWith("/api/sessions/")) return snapshotDetail("A");
      return {};
    },
  } as never;

  function Harness({ detail }: { detail: ReturnType<typeof snapshotDetail> }) {
    return React.createElement(ResearchPackage, {
      client,
      detail: detail as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => undefined,
      projects,
      request: undefined,
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { detail: snapshotDetail("A") })); });
  try {
    await settle();
    await act(async () => { (continueButton(view)!.props.onClick as () => void)(); });
    await settle();
    act(() => { view.update(React.createElement(Harness, { detail: snapshotDetail("B") })); });
    await settle();
    await act(async () => { start.reject(new Error("A-copy-failed")); await Promise.resolve(); });
    await settle();
    assert.equal(markup(view).includes("A-copy-failed"), false, "A's failure stays off B");
    assert.deepEqual(opened, []);
    assert.equal(continueButton(view)!.props.disabled, false);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("the same snapshot still opens its copy once, and a double click starts one copy", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const start = deferred<ReturnType<typeof readyOp>>();
  const opened: string[] = [];
  const starts: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/research-continuations")) {
        starts.push(path);
        return start.promise;
      }
      if (path.startsWith("/api/sessions/")) return snapshotDetail("A");
      return {};
    },
  } as never;

  let view!: ReturnType<typeof create>;
  act(() => {
    view = create(React.createElement(ResearchPackage, {
      client,
      detail: snapshotDetail("A") as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => undefined,
      projects,
      request: undefined,
    }));
  });
  try {
    await settle();
    const button = continueButton(view)!;
    await act(async () => {
      (button.props.onClick as () => void)();
      (button.props.onClick as () => void)();
    });
    await settle();
    assert.equal(starts.length, 1, "the second click on the same snapshot is ignored");
    await act(async () => { start.resolve(readyOp("A", "copy-A")); await Promise.resolve(); });
    await settle();
    assert.deepEqual(opened, ["copy-A"], "staying on A still opens the copy once");
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

function readyBranch() {
  return { ...readyOp("A", "branch-A"), sourceMessageId: "m1" };
}

test("the branch dialog is a separate entry: switching away must not open A's branch", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const start = deferred<ReturnType<typeof readyBranch>>();
  let refreshes = 0;
  const opened: string[] = [];
  const starts: string[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      if (init?.method === "POST" && path.includes("/conversation-branches")) {
        starts.push(path);
        return start.promise;
      }
      if (path.startsWith("/api/sessions/")) return liveDetail("A");
      return {};
    },
  } as never;

  function Harness({ detail }: { detail: ReturnType<typeof liveDetail> }) {
    return React.createElement(ResearchPackage, {
      client,
      detail: detail as never,
      onOpen: (id: string) => { opened.push(id); },
      onRefresh: async () => { refreshes += 1; },
      projects,
      request: { kind: "branch", projectId: "p1", sessionId: "A", messageId: "m1" },
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { detail: liveDetail("A") })); });
  try {
    await settle();
    const branch = view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.branch)[0];
    assert.ok(branch, "the branch dialog is open");
    await act(async () => { (branch!.props.onClick as () => void)(); });
    await settle();
    assert.equal(starts.length, 1);
    assert.equal(starts[0]!.includes("/conversation-branches"), true);

    act(() => { view.update(React.createElement(Harness, { detail: liveDetail("B") })); });
    await settle();
    await act(async () => { start.resolve(readyBranch()); await Promise.resolve(); });
    await settle();
    assert.equal(refreshes, 1, "the valid branch completed in the background");
    assert.deepEqual(opened, [], "a late branch copy must not pull the user off B");
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

for (const mode of ["valid", "missing-link", "wrong-session", "wrong-message", "wrong-operation"] as const) {
  test("open a branch only for the original reply and current owner: " + mode, async (context) => {
    setLanguage("zh-CN");
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const restoreDocument = stubDocument();
    const opened: string[] = [];
    const starts: string[] = [];
    const client = {
      request: async (path: string, init?: { method?: string }) => {
        if (init?.method === "POST" && path.includes("/conversation-branches")) {
          starts.push(path);
          return readyBranch();
        }
        if (path.startsWith("/api/sessions/")) return liveDetail("A");
        return {};
      },
    } as never;

    let view!: ReturnType<typeof create>;
    act(() => {
      view = create(React.createElement(ResearchPackage, {
        client,
        detail: liveDetail("A") as never,
        onOpen: (id: string) => { opened.push(id); },
        onRefresh: async verify => {
          const target = {
            ...liveDetail("branch-A"),
            researchSnapshot: { ...snapshot, role: "research_copy", sessionIds: ["branch-A"],
              operationId: mode === "wrong-operation" ? "other" : readyBranch().id },
            conversationBranch: mode === "missing-link" ? undefined : {
              sourceSessionId: mode === "wrong-session" ? "B" : "A",
              sourceMessageId: mode === "wrong-message" ? "m2" : "m1",
            },
          };
          await verify?.([target as never]);
        },
        projects,
        request: { kind: "branch", projectId: "p1", sessionId: "A", messageId: "m1" },
      }));
    });
    try {
      await settle();
      const branch = view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.branch)[0]!;
      await act(async () => { (branch.props.onClick as () => void)(); });
      await settle();
      assert.equal(starts.length, 1);
      assert.deepEqual(opened, mode === "valid" ? ["branch-A"] : []);
    } finally {
      act(() => { view.unmount(); });
      restoreDocument();
      context.mock.timers.reset();
    }
  });
}
