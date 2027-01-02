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
import { SessionSettingsMenu } from "../src/views/Composer.js";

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

const text = (node: React.ReactNode): string => {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  if (node && typeof node === "object" && "children" in node) {
    return text((node as { children?: React.ReactNode }).children);
  }
  return "";
};

test("the menu disables the environment row for a main or reviewer run", async () => {
  const client = {
    request: async (path: string) => path.endsWith("/settings")
      ? { effective: {}, overrides: {}, sources: {} }
      : [],
  };
  const render = async (running: boolean, reviewerRunning: boolean) => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(React.createElement(SessionSettingsMenu, {
        client: client as never,
        experts: [],
        reviewLevel: "quick",
        reviewerRunning,
        running,
        sessionId: "session-1",
      } as never));
    });
    const row = view.root.findAll((node) => node.type === "button"
      && typeof node.props.className === "string"
      && node.props.className.includes("session-menu-row")
      && text(node.children).includes("科学环境"))[0]!;
    const disabled = row.props.disabled;
    await act(async () => view.unmount());
    return disabled;
  };
  assert.equal(await render(true, false), true);
  assert.equal(await render(false, true), true);
  assert.equal(await render(false, false), false);
});
