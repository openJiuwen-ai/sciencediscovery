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

// A toast used to leave on a timer its reader could not stop (#1803). These
// cases own the clock, so they can show the count stopping under the pointer
// and the focus ring, and continuing from where it stopped.

import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { Toast } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { Toasts } from "../src/views/Toasts.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const INFO: Toast = { id: 1, message: "已保存", tone: "info" };
const ERROR: Toast = { id: 2, message: "保存失败", tone: "error" };

/**
 * The row calls `window.setTimeout`, as browser code should, so the node test
 * needs the two timer methods. They forward on every call rather than at setup,
 * which is what lets the test's fake clock stand in for the browser's.
 */
function stubWindowTimers(): () => void {
  const globals = globalThis as unknown as {
    window?: { clearTimeout: (id: number) => void; setTimeout: (handler: () => void, ms?: number) => number };
  };
  const previous = globals.window;
  globals.window = {
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  };
  return () => { globals.window = previous; };
}

async function mount(toasts: Toast[], dismissed: number[]): Promise<ReactTestRenderer> {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<Toasts onDismiss={(id) => dismissed.push(id)} toasts={toasts} />);
  });
  return view;
}

function rows(view: ReactTestRenderer) {
  return view.root.findAll((node) => typeof node.type === "string"
    && String(node.props.className ?? "").startsWith("toast toast-"));
}

test("a notice leaves at four seconds; an error is still there at eight", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const restore = stubWindowTimers();
  const dismissed: number[] = [];
  let view!: ReactTestRenderer;
  try {
    view = await mount([INFO, ERROR], dismissed);

    await act(async () => { context.mock.timers.tick(3_900); });
    assert.deepEqual(dismissed, [], "a notice has not finished its four seconds");

    await act(async () => { context.mock.timers.tick(200); });
    assert.deepEqual(dismissed, [INFO.id], "the notice left on its own");

    await act(async () => { context.mock.timers.tick(3_600); });
    assert.deepEqual(dismissed, [INFO.id], "an error is not read in four seconds");

    await act(async () => { context.mock.timers.tick(400); });
    assert.deepEqual(dismissed, [INFO.id, ERROR.id], "the error left after its longer wait");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("hover stops the count and leaving continues the time that was left", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const restore = stubWindowTimers();
  const dismissed: number[] = [];
  let view!: ReactTestRenderer;
  try {
    view = await mount([INFO], dismissed);
    const [row] = rows(view);
    assert.ok(row, "the notice is on screen");

    await act(async () => { context.mock.timers.tick(1_000); });
    await act(async () => { row!.props.onMouseEnter(); });

    // Far past four seconds: a paused toast may not leave under the pointer.
    await act(async () => { context.mock.timers.tick(10_000); });
    assert.deepEqual(dismissed, [], "hovering holds the notice open");

    await act(async () => { row!.props.onMouseLeave(); });
    await act(async () => { context.mock.timers.tick(2_900); });
    assert.deepEqual(dismissed, [], "the count resumes with about three seconds left");

    await act(async () => { context.mock.timers.tick(200); });
    assert.deepEqual(dismissed, [INFO.id], "it leaves after the remainder, not a fresh four seconds");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("focus stops the count too, so a keyboard user can finish reading", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const restore = stubWindowTimers();
  const dismissed: number[] = [];
  let view!: ReactTestRenderer;
  try {
    view = await mount([ERROR], dismissed);
    const [row] = rows(view);
    assert.ok(row, "the error is on screen");

    await act(async () => { context.mock.timers.tick(500); });
    await act(async () => { row!.props.onFocus(); });
    await act(async () => { context.mock.timers.tick(20_000); });
    assert.deepEqual(dismissed, [], "focus holds the error open past its eight seconds");

    await act(async () => { row!.props.onBlur(); });
    await act(async () => { context.mock.timers.tick(7_300); });
    assert.deepEqual(dismissed, [], "the error resumes with about seven and a half seconds left");

    await act(async () => { context.mock.timers.tick(300); });
    assert.deepEqual(dismissed, [ERROR.id], "it leaves after the remainder");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("one row's hover does not hold another row's clock", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const restore = stubWindowTimers();
  const dismissed: number[] = [];
  let view!: ReactTestRenderer;
  try {
    const first = { ...INFO, id: 10, message: "已保存" };
    const second = { ...INFO, id: 11, message: "已复制" };
    view = await mount([first, second], dismissed);
    const [row] = rows(view);
    assert.ok(row, "the first notice is on screen");

    await act(async () => { context.mock.timers.tick(1_000); });
    await act(async () => { row!.props.onMouseEnter(); });
    await act(async () => { context.mock.timers.tick(4_000); });
    assert.deepEqual(dismissed, [second.id], "the row nobody is reading still leaves");

    await act(async () => { row!.props.onMouseLeave(); });
    await act(async () => { context.mock.timers.tick(3_000); });
    assert.deepEqual(dismissed, [second.id, first.id], "the held row leaves once the pointer is gone");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("each row is its own live region, at the level its tone deserves", () => {
  const markup = renderToStaticMarkup(<Toasts onDismiss={() => undefined} toasts={[INFO, ERROR]} />);

  // One region per row: dropping the container's role is what stops every
  // notice from being announced twice, once politely and once assertively.
  assert.equal(markup.split('role="status"').length - 1, 1);
  assert.equal(markup.split('role="alert"').length - 1, 1);
  assert.equal(markup.split('aria-live="polite"').length - 1, 1);
  assert.equal(markup.split('aria-live="assertive"').length - 1, 1);
  assert.match(markup, /class="toast toast-info"[^>]*role="status"/);
  assert.match(markup, /class="toast toast-error"[^>]*role="alert"/);
  assert.doesNotMatch(markup, /class="toast-viewport"[^>]*role=/, "the viewport itself is not a second region");
  assert.match(markup, /aria-atomic="true"/);
});

test("the close control dismisses at once, with the name #1790 gave it", async () => {
  const restore = stubWindowTimers();
  const current = { toasts: [INFO, ERROR] };
  let removed: number[] = [];

  function Harness() {
    const [toasts, setToasts] = React.useState(current.toasts);
    return (
      <Toasts
        onDismiss={(id) => {
          removed.push(id);
          setToasts((list) => list.filter((toast) => toast.id !== id));
        }}
        toasts={toasts}
      />
    );
  }

  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<Harness />); });
    const buttons = view.root.findAllByType("button");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0]!.props["aria-label"], TEXT.toast.dismiss);
    assert.equal(buttons[1]!.props["aria-label"], TEXT.toast.dismiss);

    await act(async () => { buttons[0]!.props.onClick(); });

    assert.deepEqual(removed, [INFO.id], "the press dismisses that notification, not the other");
    assert.equal(rows(view).length, 1, "the dismissed row is gone before its timer runs out");
    assert.match(JSON.stringify(view.toJSON()), /保存失败/);
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});
