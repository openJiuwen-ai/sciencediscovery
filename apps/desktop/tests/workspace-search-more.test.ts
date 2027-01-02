// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";

// The app's toasts arm a `window.setTimeout`, and `act` needs telling that it is
// what flushes effects here: neither exists in this process.
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = { clearTimeout, setTimeout };
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** Stable across renders, the way `App` passes its own: an inline arrow here
 *  would rebuild `report` on every render, and with it the `actions` memo — which
 *  would hide exactly the stale-handler case this file exists to catch (F7). */
const onAuthRejected = () => {};

/** One page of results; `hasMore` only on the first, so the second is the last. */
function page(offset: number) {
  return {
    hasMore: offset === 0,
    limit: 20,
    offset,
    results: [{
      detail: "Project",
      id: `project:p${offset}`,
      kind: "project",
      label: `Project ${offset}`,
      projectId: `p${offset}`,
      projectName: `Project ${offset}`,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
    total: 2,
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

test("加载更多 asks for the page after the one on screen, and says it is in flight", async () => {
  // F1/F2 of the review: the actions object handed to the view has to carry the
  // current `searchMore`, and the busy flag has to reach it, or the button looks
  // active and does nothing.
  const calls: string[] = [];
  const second = deferred<unknown>();
  const client = {
    token: "",
    request: (path: string) => {
      calls.push(path);
      const offset = Number(new URL(`http://x${path}`).searchParams.get("offset") ?? 0);
      return offset === 0 ? Promise.resolve(page(0)) : second.promise;
    },
    fetchStream: () => Promise.resolve(new Response("")),
  } as unknown as ApiClient;

  let handle: ReturnType<typeof useWorkspace> | undefined;
  function Harness() {
    handle = useWorkspace(client, onAuthRejected);
    return null;
  }

  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => { renderer = create(createElement(Harness)); });
  try {
    await act(async () => { handle!.actions.search("membrane"); });
    // The field is debounced; one tick past the timer lets the request go.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    assert.equal(calls.length, 1, "the query asked once");
    assert.match(calls[0]!, /offset=0/u);
    assert.equal(handle!.state.searchResults?.hasMore, true);

    // The handler the view holds now is the one built from this render, so it
    // sees the answer on screen. With a stale capture this call returns at
    // `searchAnswer === undefined` and asks the route for nothing.
    await act(async () => { handle!.actions.searchMore(); });
    assert.equal(calls.length, 2, "加载更多 asks for the next page");
    assert.match(calls[1]!, /offset=1/u);
    assert.equal(handle!.actions.searchMoreBusy, true, "and the view is told a page is in flight");

    // A second press while that page is in flight must not start a third request.
    await act(async () => { handle!.actions.searchMore(); });
    assert.equal(calls.length, 2, "a press during the append is ignored");

    await act(async () => {
      second.resolve(page(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(handle!.actions.searchMoreBusy, false, "the flag drops when the page lands");
    assert.equal(handle!.state.searchResults?.results.length, 2, "and the page is appended");
  } finally {
    await act(async () => { renderer!.unmount(); });
  }
});
