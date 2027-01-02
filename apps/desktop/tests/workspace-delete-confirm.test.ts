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

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import { useWorkspace } from "../src/app/use-workspace.js";

// The app's toasts arm a `window.setTimeout`, which this node process does not
// have; `act` also needs telling that it is what flushes effects here.
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

/** A client with an empty token: the credential gate keeps `useWorkspace` from
 *  booting, so this case only has to look at the dialog the action opens. */
function idleClient(): ApiClient {
  return {
    token: "",
    request: () => Promise.reject(new Error("this case reads nothing")),
    fetchStream: () => Promise.resolve(new Response("")),
  } as unknown as ApiClient;
}

test("deleting a Project asks for its name; deleting a Session does not", async () => {
  const client = idleClient();
  let handle: ReturnType<typeof useWorkspace> | undefined;
  function Harness() {
    handle = useWorkspace(client, () => {});
    return null;
  }

  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  try {
    // The gate only works if the action fills it from the name the reader can
    // see: a component-level case builds its own request and would stay green
    // if this line were dropped or given the wrong value.
    const project = { id: "p1", name: "膜分离项目" } as never;
    await act(async () => {
      handle!.actions.deleteProject(project);
    });
    assert.equal(handle!.state.confirm?.requireTypedName, "膜分离项目", "the Project's own name is the gate");
    assert.equal(handle!.state.confirm?.title, "膜分离项目");

    // A Session keeps one press: its title is often a sentence the service
    // wrote from the first message, so retyping it would not match the risk.
    await act(async () => {
      handle!.actions.dismissConfirm();
    });
    const session = { id: "s1", projectId: "p1", title: "晶体结构分析" } as never;
    await act(async () => {
      handle!.actions.deleteSession(session, undefined);
    });
    assert.equal(handle!.state.confirm?.requireTypedName, undefined, "a Session is one press");
    assert.match(handle!.state.confirm?.body ?? "", /不可恢复/u);
    // The Session sentence does not promise the Project's artifact records,
    // which `deleteSession` leaves in the catalog.
    assert.doesNotMatch(handle!.state.confirm?.body ?? "", /产物版本/u);
  } finally {
    await act(async () => {
      renderer!.unmount();
    });
  }
});
