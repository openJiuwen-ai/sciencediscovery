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
 * An expired inspection may replay the original bytes only while that import
 * still owns the dialog. Client swap, request change, close or unmount must
 * not send the fallback POST. Other 409s stay unretriable; a current failure
 * still leaves the confirm button available for a manual retry.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import { ApiRequestError } from "../src/api/client.js";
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

const inspect = {
  manifest: { source: { title: "note" }, omissions: [] },
  objectCount: 2,
  recordsBytes: 4,
  packageChecksum: "a".repeat(64),
};

type ImportCall = { checksum: boolean; bytes: number };

const request = { kind: "import" as const, projectId: "p1" };

async function openInspected(
  client: { request: (path: string, init?: { body?: unknown }) => Promise<unknown> },
  onOpen: (id: string) => void = () => undefined,
) {
  let tree!: ReturnType<typeof create>;
  await act(async () => {
    tree = create(React.createElement(ResearchPackage, {
      ...props, client: client as never, request, onOpen,
    }));
  });
  await settle();
  const input = tree.root.findAllByProps({ type: "file" })[0]!;
  await act(async () => {
    (input.props.onChange as (event: unknown) => void)({ target: { files: [new File(["abc"], "demo.sdresearch")] } });
  });
  await settle();
  const button = tree.root.findAllByProps({ className: "primary-button" })[0]!;
  assert.equal(!!button.props.disabled, false);
  return { tree, button };
}

test("an expired inspection replays the file once while the import is still current", async () => {
  setLanguage("zh-CN");
  const reset = stubDocument();
  const calls: ImportCall[] = [];
  const opened: string[] = [];
  const client = {
    request: async (path: string, init?: { body?: unknown }) => {
      if (path.includes("/inspect")) return inspect;
      if (!path.includes("/import")) throw Error("unexpected " + path);
      const checksum = path.includes("inspectionChecksum=");
      calls.push({ checksum, bytes: init?.body instanceof Blob ? init.body.size : 0 });
      if (checksum) throw new ApiRequestError("Inspected package expired; upload it again", 409);
      return { importedSessionIds: ["restored"] };
    },
  };
  let tree!: ReturnType<typeof create>;
  try {
    const openedDialog = await openInspected(client, id => { opened.push(id); });
    tree = openedDialog.tree;
    await act(async () => { (openedDialog.button.props.onClick as () => void)(); });
    await settle();
    assert.deepEqual(calls, [{ checksum: true, bytes: 0 }, { checksum: false, bytes: 3 }]);
    assert.deepEqual(opened, ["restored"]);
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 0);
  } finally {
    await act(async () => { tree.unmount(); });
    reset();
  }
});

test("other import conflicts do not replay the file, and confirm stays available", async () => {
  setLanguage("zh-CN");
  const reset = stubDocument();
  const calls: ImportCall[] = [];
  let attempts = 0;
  const client = {
    request: async (path: string, init?: { body?: unknown }) => {
      if (path.includes("/inspect")) return inspect;
      if (!path.includes("/import")) throw Error("unexpected " + path);
      const checksum = path.includes("inspectionChecksum=");
      calls.push({ checksum, bytes: init?.body instanceof Blob ? init.body.size : 0 });
      attempts += 1;
      if (attempts === 1) throw new ApiRequestError("Research package import is already in progress", 409);
      return { importedSessionIds: ["restored"] };
    },
  };
  let tree!: ReturnType<typeof create>;
  try {
    const openedDialog = await openInspected(client);
    tree = openedDialog.tree;
    await act(async () => { (openedDialog.button.props.onClick as () => void)(); });
    await settle();
    assert.deepEqual(calls, [{ checksum: true, bytes: 0 }]);
    const retry = tree.root.findAllByProps({ className: "primary-button" })[0]!;
    assert.equal(!!retry.props.disabled, false);
    await act(async () => { (retry.props.onClick as () => void)(); });
    await settle();
    assert.deepEqual(calls, [{ checksum: true, bytes: 0 }, { checksum: true, bytes: 0 }]);
    assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 0);
  } finally {
    await act(async () => { tree.unmount(); });
    reset();
  }
});

for (const change of ["client", "request", "unmount", "close"] as const) {
  test(`an expired inspection does not replay the file after ${change}`, async () => {
    setLanguage("zh-CN");
    const reset = stubDocument();
    const calls: ImportCall[] = [];
    const opened: string[] = [];
    const wait = Promise.withResolvers<void>();
    const client = (owner: string) => ({
      request: async (path: string, init?: { body?: unknown }) => {
        if (path.includes("/inspect")) return inspect;
        if (!path.includes("/import")) throw Error("unexpected " + path);
        const checksum = path.includes("inspectionChecksum=");
        calls.push({ checksum, bytes: init?.body instanceof Blob ? init.body.size : 0 });
        if (owner === "A" && checksum) {
          await wait.promise;
          throw new ApiRequestError("Inspected package expired; upload it again", 409);
        }
        return { importedSessionIds: [owner + "-copy"] };
      },
    });
    const first = client("A"), second = client("B");
    let tree!: ReturnType<typeof create>, mounted = true;
    try {
      const openedDialog = await openInspected(first);
      tree = openedDialog.tree;
      await act(async () => { (openedDialog.button.props.onClick as () => void)(); });
      await settle();
      assert.deepEqual(calls, [{ checksum: true, bytes: 0 }]);
      if (change === "unmount") {
        await act(async () => { tree.unmount(); });
        mounted = false;
      } else if (change === "close") {
        const close = tree.root.findByProps({ className: "modal-close" });
        await act(async () => { (close.props.onClick as () => void)(); });
      } else {
        await act(async () => {
          tree.update(React.createElement(ResearchPackage, {
            ...props,
            client: (change === "client" ? second : first) as never,
            request: change === "request" ? { kind: "import" as const, projectId: "p1" } : request,
            onOpen: (id: string) => { opened.push(id); },
          }));
        });
        await settle();
      }
      await act(async () => { wait.resolve(); });
      await settle();
      assert.deepEqual(calls, [{ checksum: true, bytes: 0 }], "retired import replayed the file");
      assert.equal(opened.length, 0);
      if (mounted && change !== "close") {
        assert.equal(tree.root.findAllByProps({ className: "primary-button" }).length, 1);
        assert.equal(JSON.stringify(tree.toJSON()).includes("expired"), false);
      }
    } finally {
      wait.resolve();
      if (mounted) await act(async () => { tree.unmount(); });
      reset();
    }
  });
}
