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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import { TEXT, setLanguage } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.researchPackage;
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

test("a failed inspect stays at one request until the user retries, and a late project inspects once", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const inspects: string[] = [];
  let failStatus = 400;
  const client = {
    request: async (path: string) => {
      if (path.includes("/inspect")) {
        inspects.push(path);
        const error = new Error(failStatus === 400 ? "bad package" : "unavailable") as Error & { status?: number };
        error.status = failStatus;
        throw error;
      }
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      return {};
    },
  } as never;

  function Harness({ projectId }: { projectId?: string }) {
    return React.createElement(ResearchPackage, {
      ...props,
      client,
      request: { kind: "import", ...(projectId ? { projectId } : {}) },
    });
  }

  let view!: ReturnType<typeof create>;
  act(() => { view = create(React.createElement(Harness, { projectId: "p1" })); });
  try {
    await settle();
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "pkg.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
    });
    await settle();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => { context.mock.timers.tick(1_000); await Promise.resolve(); });
    }
    assert.equal(inspects.length, 1, `400 inspect retried: ${inspects.join(" | ")}`);

    failStatus = 503;
    const retry = view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.retryInspect)[0];
    assert.ok(retry, "explicit inspect retry is missing");
    await act(async () => { (retry!.props.onClick as () => void)(); });
    await settle();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => { context.mock.timers.tick(1_000); await Promise.resolve(); });
    }
    assert.equal(inspects.length, 2, `503 inspect retried: ${inspects.join(" | ")}`);

    act(() => { view.unmount(); });
    inspects.length = 0;
    act(() => { view = create(React.createElement(Harness, {})); });
    await settle();
    const delayedInput = view.root.findAllByProps({ type: "file" })[0]!;
    await act(async () => {
      (delayedInput.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
    });
    await settle();
    assert.equal(inspects.length, 0, "inspect ran before the destination project existed");
    const select = view.root.findAll((node) => node.props.className === "research-import-select")[0]!;
    await act(async () => {
      (select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "p1" } });
    });
    await settle();
    assert.equal(inspects.length, 1, `delayed project inspect count ${inspects.length}`);

    act(() => { view.unmount(); });
    inspects.length = 0;
    failStatus = 503;
    act(() => { view = create(React.createElement(Harness, { projectId: "p1" })); });
    await settle();
    const unavailableInput = view.root.findAllByProps({ type: "file" })[0]!;
    await act(async () => {
      (unavailableInput.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
    });
    await settle();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => { context.mock.timers.tick(1_000); await Promise.resolve(); });
    }
    assert.equal(inspects.length, 1, `503 inspect retried: ${inspects.join(" | ")}`);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("closing the import dialog discards a late inspect response", async (context) => {
  setLanguage("zh-CN");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => { release = resolve; });
  const client = {
    request: async (path: string) => {
      if (path.includes("/inspect")) return await pending;
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      return {};
    },
  } as never;
  let view!: ReturnType<typeof create>;
  act(() => {
    view = create(React.createElement(ResearchPackage, {
      ...props, client, request: { kind: "import", projectId: "p1" },
    }));
  });
  try {
    await settle();
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({
        target: { files: [new File([new Uint8Array([9])], "late.sdresearch")] },
      });
    });
    const close = view.root.findAll((node) => node.type === "button" && String(node.props.children) === t.cancelAction)[0]!;
    await act(async () => { (close.props.onClick as () => void)(); });
    await act(async () => {
      release({ manifest: { omissions: [], source: { title: "late-package" } }, objectCount: 7, recordsBytes: 12 });
      await Promise.resolve();
    });
    await settle();
    const markup = JSON.stringify(view.toJSON());
    assert.equal(markup.includes("late-package"), false);
    assert.equal(markup.includes(t.confirmImport), false);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
});
