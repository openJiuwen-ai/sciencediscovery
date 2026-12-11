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
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { SessionEnvironmentRow, selectionFrom } from "../src/views/SessionEnvironmentRow.js";

test("a session environment value maps to inherit, managed, or one external id", () => {
  assert.deepEqual(selectionFrom(undefined), { mode: "inherit" });
  assert.deepEqual(selectionFrom(null), { mode: "managed" });
  assert.deepEqual(selectionFrom("external-1"), { mode: "external", environmentId: "external-1" });
});

test("the environment row is disabled while a run is in flight", async () => {
  const client = {
    request: async (path: string) => path.endsWith("/settings")
      ? { effective: {}, overrides: {}, sources: {} }
      : [],
  };
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(React.createElement(SessionEnvironmentRow, {
        client: client as never,
        disabled: true,
        sessionId: "session-1",
      }));
    });
    const trigger = view.root.findAll((node) =>
      node.type === "button" && node.props["aria-haspopup"] === "true")[0]!;
    assert.equal(trigger.props.disabled, true);
  } finally {
    if (view) await act(async () => view.unmount());
  }
});
