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
//
// The second half is the stack's bound (#1828): a batch reports one toast per
// file, so the view shows three rows and folds the older ones. The folded rows
// are still mounted — their own timers are what make them expire — so the count
// of rows in the tree stays whole while only three are visible.

import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { pushToast, TOAST_VISIBLE_LIMIT } from "../src/app/toast-stack.js";
import type { Toast } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { Toasts } from "../src/views/Toasts.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const INFO: Toast = { id: 1, message: "已保存", tone: "info", count: 1 };
const ERROR: Toast = { id: 2, message: "保存失败", tone: "error", count: 1 };

function burst(size: number): Toast[] {
  return Array.from({ length: size }, (_, index) => ({
    id: index + 1,
    message: `第 ${index + 1} 个文件上传失败`,
    tone: "error",
    count: 1,
  }));
}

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

/** The wrapper that the fold hides; a row inside one is still mounted. */
function slots(view: ReactTestRenderer) {
  return view.root.findAll((node) => typeof node.type === "string"
    && node.props.className === "toast-row-slot");
}

function fold(view: ReactTestRenderer) {
  return view.root.findAll((node) => typeof node.type === "string"
    && node.props.className === "toast-more")[0];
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

// ── the folded stack (#1828) ────────────────────────────────────────────────

test("ten messages show three rows and fold the other seven", async () => {
  const restore = stubWindowTimers();
  let view!: ReactTestRenderer;
  try {
    const list = burst(10);
    view = await mount(list, []);

    assert.equal(TOAST_VISIBLE_LIMIT, 3);
    // Every row stays mounted: a folded one is hidden, not unmounted, because
    // its own countdown is what makes it leave.
    assert.equal(rows(view).length, 10);
    assert.equal(slots(view).filter((slot) => slot.props.hidden === true).length, 7);
    assert.equal(slots(view).filter((slot) => slot.props.hidden !== true).length, 3);

    const control = fold(view);
    assert.ok(control, "the fold offers a way to open it");
    assert.equal(control!.props["aria-expanded"], false);
    assert.equal(control!.props.children, TEXT.toast.more(7));
    assert.match(TEXT.toast.more(7), /还有 7 条通知/);
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("the fold opens to every row and closes again", async () => {
  const restore = stubWindowTimers();
  let view!: ReactTestRenderer;
  try {
    view = await mount(burst(10), []);
    const control = fold(view);
    assert.ok(control, "the fold control is there");

    await act(async () => { control!.props.onClick(); });

    assert.equal(slots(view).filter((slot) => slot.props.hidden === true).length, 0,
      "every row is visible once the fold is open");
    assert.equal(fold(view)!.props["aria-expanded"], true);
    assert.equal(fold(view)!.props.children, TEXT.toast.collapse);

    await act(async () => { fold(view)!.props.onClick(); });

    assert.equal(slots(view).filter((slot) => slot.props.hidden === true).length, 7,
      "closing folds the older rows again");
    assert.equal(fold(view)!.props["aria-expanded"], false);
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("closing a row recomputes how many are folded", async () => {
  const restore = stubWindowTimers();
  const start = burst(10);
  let view!: ReactTestRenderer;

  function Harness() {
    const [toasts, setToasts] = React.useState(start);
    return (
      <Toasts
        onDismiss={(id) => setToasts((list) => list.filter((toast) => toast.id !== id))}
        toasts={toasts}
      />
    );
  }

  try {
    await act(async () => { view = create(<Harness />); });
    const visible = slots(view).filter((slot) => slot.props.hidden !== true);
    const buttons = visible.flatMap((slot) => slot.findAllByType("button"));
    assert.equal(buttons.length, 3, "each visible row has one close control");

    await act(async () => { buttons[buttons.length - 1]!.props.onClick(); });

    assert.equal(rows(view).length, 9, "the row the reader closed is gone");
    assert.equal(slots(view).filter((slot) => slot.props.hidden === true).length, 6);
    assert.equal(fold(view)!.props.children, TEXT.toast.more(6));
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("a folded row keeps the clock it started with", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const restore = stubWindowTimers();
  const dismissed: number[] = [];
  let view!: ReactTestRenderer;
  try {
    view = await mount(burst(10), dismissed);

    // The oldest row is folded but still mounted, so its eight seconds keep
    // running; unmounting it would have silently stopped them.
    await act(async () => { context.mock.timers.tick(8_100); });

    assert.ok(dismissed.includes(1), "the folded row expired on its own");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("a repeated message shows its count and a single one does not", () => {
  const repeated = renderToStaticMarkup(
    <Toasts onDismiss={() => undefined} toasts={[{ ...ERROR, count: 3 }]} />,
  );
  assert.match(repeated, /class="toast-count"[^>]*>×3</);
  assert.match(repeated, /保存失败/);

  const once = renderToStaticMarkup(<Toasts onDismiss={() => undefined} toasts={[ERROR]} />);
  assert.doesNotMatch(once, /toast-count/);
});

test("consecutive repeats fold into one row; a new sentence starts a new one", () => {
  const first: Toast = { id: 1, message: "上传失败", tone: "error", count: 1 };
  const repeat: Toast = { id: 2, message: "上传失败", tone: "error", count: 1 };
  const notice: Toast = { id: 3, message: "已保存", tone: "info", count: 1 };

  const once = pushToast([], first);
  const twice = pushToast(once, repeat);
  assert.equal(twice.length, 1);
  assert.equal(twice[0]!.id, first.id, "the row on screen keeps its identity and its clock");
  assert.equal(twice[0]!.count, 2);

  const three = pushToast(twice, { ...repeat, id: 4 });
  assert.equal(three[0]!.count, 3);

  assert.equal(pushToast(three, notice).length, 2, "a different sentence is its own row");
  assert.equal(pushToast(three, { ...repeat, id: 5, tone: "info" }).length, 2,
    "the same sentence in another tone is its own row");
  assert.equal(pushToast(pushToast(once, notice), repeat).length, 3,
    "only the row directly above can be folded into");
});
