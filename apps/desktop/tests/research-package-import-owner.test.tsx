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
 * Import inspect, submit and refresh belong to one dialog opening. Closing,
 * reopening, swapping the client or request, or unmounting must drop a late
 * success or failure. Two submit callbacks in the same frame may start only
 * one import. Manual retry stays available after a current failure.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import { setLanguage } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const props = {
  onOpen: () => undefined,
  onRefresh: async () => undefined,
  projects: [{
    id: "p1",
    name: "Inbox",
    createdAt: "2026-12-22T00:00:00.000Z",
    remoteRunnerHostIds: [],
    settingsOverrides: {},
  }],
};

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

type Stage = "inspect" | "import" | "refresh";
type Change = "client" | "reopen" | "unmount" | "request";
async function exercise(stage: Stage, change: Change | "none", failure = false, action = "single") {
  setLanguage("zh-CN");
  const reset = stubDocument();
  const calls: string[] = [], opened: string[] = [], refreshed: string[] = [];
  const wait = Promise.withResolvers<void>(), next = Promise.withResolvers<void>();
  let rejected = false;
  const inspect = { manifest: { source: { title: "note" }, omissions: [] }, objectCount: 2, recordsBytes: 4, packageChecksum: "a".repeat(64) };
  const client = (owner: string) => ({
    request: async (path: string) => {
      const op = path.includes("/inspect") ? "inspect" : path.includes("/import") ? "import" : "unexpected";
      calls.push(owner + " " + op);
      if (owner === "A" && op === stage) {
        await wait.promise;
        if (failure && !rejected) { rejected = true; throw Error("old-request-failed"); }
      }
      if (owner === "B" && op === "inspect" && action === "overlap") await next.promise;
      if (op === "inspect") return inspect;
      if (op === "import") return { importedSessionIds: [owner + "-copy"] };
      throw Error("unexpected " + path);
    },
  });
  const a = client("A"), b = client("B");
  const request = { kind: "import" as const, projectId: "p1" };
  const newRequest = { ...request };
  const render = (owner: string) => React.createElement(ResearchPackage, {
    ...props, request: owner === "A" || change === "client" ? request : newRequest,
    client: (change === "client" && owner === "B" ? b : a) as never,
    onOpen: id => { opened.push(owner + " " + id); },
    onRefresh: async () => {
      refreshed.push(owner);
      if (owner === "A" && stage === "refresh") {
        await wait.promise;
        if (failure) throw Error("old-request-failed");
      }
    },
  });
  let tree!: ReturnType<typeof create>, mounted = true;
  const button = () => tree.root.findAllByProps({ className: "primary-button" })[0];
  const file = () => tree.root.findAllByProps({ type: "file" })[0]!;
  const snapshot = () => JSON.stringify(tree.toJSON()) ?? "";
  async function select(name: string) {
    const selected = new File(["text"], name + ".sdresearch");
    await act(async () => { (file().props.onChange as (event: unknown) => void)({ target: { files: [selected] } }); });
    await settle();
  }
  try {
    await act(async () => { tree = create(render("A")); });
    await settle();
    await select("one");
    const submit = button()!.props.onClick as () => void;
    if (stage !== "inspect") {
      assert.equal(!!button()!.props.disabled, false);
      if (action !== "stale") {
        await act(async () => { submit(); if (action === "same-frame") submit(); });
        await settle();
        assert.equal(calls.filter(c => c === "A import").length, 1, "only one import may start");
        if (stage === "refresh") assert.deepEqual(refreshed, ["A"]);
      }
    }
    if (change === "unmount") {
      await act(async () => { tree.unmount(); });
      mounted = false;
    } else if (change !== "none") {
      if (change === "reopen") {
        const close = tree.root.findByProps({ className: "modal-close" });
        assert.equal(!!close.props.disabled, false);
        await act(async () => { (close.props.onClick as () => void)(); });
      }
      await act(async () => { tree.update(render("B")); });
      await settle();
      if (action === "overlap") {
        assert.ok(!file().props.disabled, "new client must not be blocked by the old request");
        await select("two");
        assert.equal(calls.at(-1), "B inspect");
      }
      if (action === "stale") await act(async () => { submit(); });
    }
    await act(async () => { wait.resolve(); });
    await settle();
    if (change === "none") {
      if (failure) {
        assert.ok(snapshot().includes("old-request-failed"));
        assert.ok(!button()?.props.disabled);
        await act(async () => { (button()!.props.onClick as () => void)(); });
        await settle();
      }
      assert.equal(calls.filter(c => c === "A import").length, failure ? 2 : 1);
      assert.deepEqual(opened, ["A A-copy"]);
      assert.deepEqual(refreshed, ["A"]);
      assert.equal(button(), undefined);
    } else {
      if (action === "stale") assert.deepEqual(calls, ["A inspect"], "old click must have no effect");
      assert.deepEqual(refreshed, stage === "refresh" ? ["A"] : [], "stale operation started refresh");
      assert.deepEqual(opened, [], "stale operation navigated");
      if (mounted) {
        assert.ok(button(), "old operation closed new dialog");
        assert.ok(!snapshot().includes("old-request-failed"), "old error reached new dialog");
        assert.ok(button()!.props.disabled, "no current inspection should enable submit");
        if (action === "overlap") {
          assert.ok(file().props.disabled, "old completion unlocked a newer request");
          await act(async () => { next.resolve(); }); await settle();
          assert.ok(!button()!.props.disabled);
          await act(async () => { (button()!.props.onClick as () => void)(); }); await settle();
          assert.deepEqual(opened, ["B B-copy"]);
          assert.deepEqual(refreshed, stage === "refresh" ? ["A", "B"] : ["B"]);
        } else assert.ok(!file().props.disabled);
      }
    }
  } finally {
    if (mounted) await act(async () => { tree.unmount(); });
    wait.resolve(); next.resolve(); reset();
  }
}
test("normal import", () => exercise("import", "none"));
test("same-frame submit callbacks", () => exercise("import", "none", false, "same-frame"));
test("explicit retry after failure", () => exercise("import", "none", true));
test("stale submit after close and reopen", () => exercise("import", "reopen", false, "stale"));
test("stale submit after client change", () => exercise("import", "client", false, "stale"));
for (const stage of ["inspect", "import", "refresh"] as const) {
  for (const change of ["client", "request"] as const) {
    for (const fail of [true, false]) test(stage + " " + change + " " + (fail ? "reject" : "resolve"), () => exercise(stage, change, fail));
  }
  test(stage + " client overlap", () => exercise(stage, "client", false, "overlap"));
  test(stage + " unmount", () => exercise(stage, "unmount"));
}

test("a closed import stays closed after the visit request is cleared for a new client", async () => {
  setLanguage("zh-CN");
  const reset = stubDocument();
  const opened: string[] = [];
  const request = { kind: "import" as const, projectId: "p1" };
  const makeClient = () => ({
    request: async (path: string) => {
      if (path.includes("/inspect")) {
        return { manifest: { source: { title: "note" }, omissions: [] }, objectCount: 2, recordsBytes: 4, packageChecksum: "a".repeat(64) };
      }
      throw Error("unexpected " + path);
    },
  });
  const first = makeClient(), second = makeClient();
  let tree!: ReturnType<typeof create>;
  try {
    await act(async () => {
      tree = create(React.createElement(ResearchPackage, {
        ...props, request, client: first as never, onOpen: (id: string) => { opened.push(id); },
      }));
    });
    await settle();
    const close = tree.root.findByProps({ className: "modal-close" });
    await act(async () => { (close.props.onClick as () => void)(); });
    await settle();
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 0);
    await act(async () => {
      tree.update(React.createElement(ResearchPackage, {
        ...props, request: undefined, client: second as never, onOpen: (id: string) => { opened.push(id); },
      }));
    });
    await settle();
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 0, "closed import reopened");
    assert.equal(opened.length, 0);
    await act(async () => {
      tree.update(React.createElement(ResearchPackage, {
        ...props, request: { kind: "import" as const, projectId: "p1" }, client: second as never, onOpen: (id: string) => { opened.push(id); },
      }));
    });
    await settle();
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 1, "explicit reopen missing");
    assert.ok(tree.root.findAllByProps({ className: "primary-button" })[0]!.props.disabled);
  } finally {
    await act(async () => { tree.unmount(); });
    reset();
  }
});

test("clearing the import request discards a late inspect and submit", async () => {
  setLanguage("zh-CN");
  const reset = stubDocument();
  const opened: string[] = [];
  const wait = Promise.withResolvers<void>();
  const inspect = { manifest: { source: { title: "late-package" }, omissions: [] }, objectCount: 2, recordsBytes: 4, packageChecksum: "a".repeat(64) };
  const client = {
    request: async (path: string) => {
      if (path.includes("/inspect")) {
        await wait.promise;
        return inspect;
      }
      if (path.includes("/import")) return { importedSessionIds: ["late-copy"] };
      throw Error("unexpected " + path);
    },
  };
  let tree!: ReturnType<typeof create>;
  try {
    await act(async () => {
      tree = create(React.createElement(ResearchPackage, {
        ...props, client: client as never, request: { kind: "import" as const, projectId: "p1" },
        onOpen: (id: string) => { opened.push(id); },
      }));
    });
    await settle();
    const input = tree.root.findAllByProps({ type: "file" })[0]!;
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [new File(["text"], "late.sdresearch")] } });
    });
    await act(async () => {
      tree.update(React.createElement(ResearchPackage, {
        ...props, client: client as never, request: undefined,
        onOpen: (id: string) => { opened.push(id); },
      }));
    });
    await settle();
    await act(async () => { wait.resolve(); });
    await settle();
    const markup = JSON.stringify(tree.toJSON()) ?? "";
    assert.equal(markup.includes("late-package"), false);
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 0);
    assert.equal(opened.length, 0);
  } finally {
    wait.resolve();
    await act(async () => { tree.unmount(); });
    reset();
  }
});
