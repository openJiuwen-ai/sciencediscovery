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
 * 设置 › 通用 › 检查更新 (W42).
 *
 * The row is a thin shell over `window.sdShell.update`, so what needs pinning
 * is the set of states it must not confuse: no bridge at all, a bridge that
 * answers with an error immediately (updater not armed), a bridge that answers
 * null and only later has a verdict, and a verdict that never arrives.
 *
 * Two things about the markup these cases read, both of which cost a round of
 * debugging to learn:
 *  - `Row` draws its "!" affordance as a <button> *before* the control slot,
 *    so `findAllByType("button")[0]` is the hint mark, not the action. The
 *    action is picked by its class.
 *  - The hint is only rendered while the affordance is open — a tooltip is
 *    not in the static tree. Assertions about it therefore go through
 *    `hintVisible` output (the `<small>`), which is the only hint text a
 *    static render can see.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TEXT } from "../src/text.js";
import { UpdateCheckRow } from "../src/views/settings/UpdateCheckRow.js";
import { act, create } from "./support/dom-renderer.js";

// react-test-renderer warns on every mount without this, and the warning is
// noise in a suite whose failures should be read.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = TEXT.settings.general.update;

/** A window stub with just enough surface for the settings Row wrapper: it
 *  attaches resize/scroll listeners when its hint text opens, and reads
 *  `getComputedStyle` to place the popover. The row's own logic never looks at
 *  any of it. */
function windowStub(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ...extra,
  };
}

function setWindow(value: Record<string, unknown> | undefined): void {
  if (value === undefined) {
    delete (globalThis as { window?: unknown }).window;
    return;
  }
  (globalThis as { window?: unknown }).window = windowStub(value);
}

function withBridge(update: unknown): void {
  setWindow({ sdShell: { update } });
}

afterEach(() => { setWindow(undefined); });

/** Every string a rendered tree puts on screen, flattened. */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (node !== null && typeof node === "object" && "children" in node) {
    const children = (node as { children?: unknown }).children;
    return Array.isArray(children) ? children.map(textOf).join(" ") : "";
  }
  return "";
}

/** The action button, as opposed to the hint affordance that shares the tag. */
function actionButtons(view: { root: { findAllByType: (type: string) => { props: Record<string, unknown> }[] } }) {
  return view.root.findAllByType("button")
    .filter((node) => String(node.props.className ?? "").includes("secondary-button"));
}

test("W42: no shell bridge — the row says so instead of offering a dead button", () => {
  setWindow({});
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(html.includes(t.unavailable), "a browser-only environment must state that checks are unavailable");
  // The sentence itself contains the action's words in zh (「检查更新」 is inside
  // 「当前环境不支持检查更新」), so the check is for the control, not the string.
  assert.ok(!html.includes("secondary-button"), "no button when there is nothing behind it");
});

test("W42: bridge present — the row offers the button", () => {
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const html = renderToStaticMarkup(React.createElement(UpdateCheckRow));
  assert.ok(html.includes("secondary-button"), "the button must render when the shell can answer");
  assert.ok(html.includes(t.action), "and it must be labelled with the action");
});

test("W42: an immediate error (updater not armed) is reported, not swallowed", async () => {
  let calls = 0;
  withBridge({
    checkNow: async () => { calls += 1; return { kind: "error", message: "updater not active" }; },
    checkResult: async () => null,
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  assert.ok(button, "the action button is on screen before the click");
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  assert.equal(calls, 1, "the click must reach the shell exactly once");
  assert.ok(textOf(renderer.toJSON()).includes(t.failed),
    "an unarmed updater reads as a failed check, not as silence");
});

test("W42: null means 'probe running' — the verdict is polled until it lands", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let polls = 0;
  withBridge({
    checkNow: async () => null,
    checkResult: async () => {
      polls += 1;
      // The first poll is before the probe settles, the second has the answer.
      return polls >= 2 ? { kind: "checked" } : null;
    },
  });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  // Two poll intervals: the first poll answers "not yet" and queues another.
  await act(async () => { context.mock.timers.tick(500); });
  await act(async () => { context.mock.timers.tick(500); });
  assert.ok(polls >= 2, `expected the row to poll again for a verdict, saw ${polls}`);
  assert.ok(textOf(renderer.toJSON()).includes(t.checked), "a settled probe reports completion");
});

test("W42: a verdict that never arrives times out instead of spinning forever", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  withBridge({ checkNow: async () => null, checkResult: async () => null });
  const renderer = await act(async () => create(React.createElement(UpdateCheckRow)));
  const [button] = actionButtons(renderer);
  await act(async () => { (button.props as { onClick: () => void }).onClick(); });
  await act(async () => {
    // Past the 30s poll budget; each tick runs whatever poll is queued.
    for (let elapsed = 0; elapsed < 32_000; elapsed += 500) {
      context.mock.timers.tick(500);
      await Promise.resolve();
    }
  });
  assert.ok(textOf(renderer.toJSON()).includes(t.failed),
    "an endless poll must end in a failure line, not a stuck spinner");
});
