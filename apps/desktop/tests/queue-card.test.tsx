// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";

import type { SessionRun } from "../src/api/types.js";
import { QueueCard } from "../src/views/QueueCard.js";

// The queue card's own contracts, drawn from the review's findings: a drag
// the reader cancelled writes nothing (F17), a drop the rows accepted always
// writes — the negotiated dropEffect is not a gate (the Electron reorder
// fix) — the grip's arrows are the keyboard's reorder (F18), and the pencil
// and bin keys reach the handlers the card is handed (F20's rendered-card
// proof).

/** The store subscription QueueCard mounts (`useLanguage`) needs a window;
 *  this suite has none, so provide the minimum the hook reads. */
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
globals.window = globals.window ?? { setTimeout: (callback: () => void) => setTimeout(callback) };
globals.IS_REACT_ACT_ENVIRONMENT = true;

function queuedRun(id: string, prompt: string, order: number): SessionRun {
  return {
    annotationIds: [], createdAt: "2026-01-01T00:00:00.000Z", id, prompt, queueOrder: order,
    references: [], sessionId: "s", settingsSnapshot: {}, status: "queued",
  } as never;
}

const rows: SessionRun[] = [queuedRun("q1", "first question", 1), queuedRun("q2", "second question", 2)];

/** A fake `DataTransfer`: the drag's negotiation surface. The card must not
 *  gate the write on `dropEffect` — Electron reports "none" for drops the
 *  rows accepted — so the value here exercises that the write ignores it. */
function dataTransfer(dropEffect: string, effectAllowed = "move") {
  return {
    dropEffect,
    effectAllowed,
    getData: () => "",
    setData: () => {},
  };
}

function gripOf(root: ReactTestInstance): ReactTestInstance {
  const grips = root.findAllByProps({ className: "queued-run-grip" });
  assert.equal(grips.length, rows.length, "one grip per row");
  const grip = grips[0];
  assert.ok(grip);
  return grip;
}

function dragStart(grip: ReactTestInstance, runId: string) {
  act(() => {
    grip.props.onDragStart({
      dataTransfer: dataTransfer("none", "move"),
      preventDefault: () => {},
    });
  });
  void runId;
}

test("a cancelled drag (Escape) writes nothing (F17)", () => {
  const orders: string[][] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onReorder: (ids) => orders.push([...ids]),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // The drag starts on the first row's grip and the preview moves the row
  // over the second — then the reader presses Escape: `dragend` fires with
  // no drop behind it, and the only honest result is no write at all.
  const grip = gripOf(root);
  dragStart(grip, "q1");
  const listItems = root.findAllByType("li");
  const second = listItems[1];
  assert.ok(second);
  act(() => {
    second.props.onDragOver({ dataTransfer: dataTransfer("move"), preventDefault: () => {} });
  });
  const first = listItems[0];
  assert.ok(first);
  act(() => {
    first.props.onDragEnd();
  });

  assert.deepEqual(orders, [], "a cancelled drag wrote nothing (F17)");
  act(() => { renderer?.unmount(); });
});

test("a drop the rows accepted always writes, whatever dropEffect reports (Electron reorder fix)", () => {
  const orders: string[][] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onReorder: (ids) => orders.push([...ids]),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // The drag moves the preview, then lands on a row. Electron negotiates the
  // drop's effect to "none" even for drops the rows accepted, so the write
  // must key on the drop itself — `dragover` already accepted it — and never
  // on the negotiated value: gating here is what made every real reorder in
  // the desktop shell snap back unsaved.
  const grip = gripOf(root);
  dragStart(grip, "q1");
  const listItems = root.findAllByType("li");
  const second = listItems[1];
  assert.ok(second);
  act(() => {
    second.props.onDragOver({ dataTransfer: dataTransfer("move"), preventDefault: () => {} });
  });
  act(() => {
    second.props.onDrop({ dataTransfer: dataTransfer("none"), preventDefault: () => {} });
  });
  // `dragend` follows the drop; it must not write a second time.
  const first = listItems[0];
  assert.ok(first);
  act(() => {
    first.props.onDragEnd();
  });

  assert.deepEqual(orders, [["q2", "q1"]], "the accepted drop wrote the preview order despite dropEffect none");
  act(() => { renderer?.unmount(); });
});

test("a committed drop writes the preview order once (F17)", () => {
  const orders: string[][] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onReorder: (ids) => orders.push([...ids]),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  const grip = gripOf(root);
  dragStart(grip, "q1");
  const listItems = root.findAllByType("li");
  const second = listItems[1];
  assert.ok(second);
  act(() => {
    second.props.onDragOver({ dataTransfer: dataTransfer("move"), preventDefault: () => {} });
  });
  act(() => {
    second.props.onDrop({ dataTransfer: dataTransfer("move"), preventDefault: () => {} });
  });
  // `dragend` follows the drop; it must not write a second time.
  const first = listItems[0];
  assert.ok(first);
  act(() => {
    first.props.onDragEnd();
  });

  assert.deepEqual(orders, [["q2", "q1"]], "the committed drop wrote the preview order exactly once (F17)");
  act(() => { renderer?.unmount(); });
});

test("the grip's arrows reorder without a pointer (F18)", () => {
  const orders: string[][] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onReorder: (ids) => orders.push([...ids]),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // ArrowDown on the first row's grip moves it after the second — the same
  // write the drag makes, from the keyboard alone.
  const grip = gripOf(root);
  act(() => {
    grip.props.onKeyDown({ key: "ArrowDown", preventDefault: () => {} });
  });
  assert.deepEqual(orders, [["q2", "q1"]], "ArrowDown moved the row down (F18)");

  // The parent writes the new queue back, as the real one does; ArrowUp on
  // the moved row (now second) brings it back up.
  act(() => { renderer?.unmount(); });
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: [rows[1]!, rows[0]!],
      onReorder: (ids) => orders.push([...ids]),
    }));
  });
  assert.ok(renderer);
  const grips = renderer.root.findAllByProps({ className: "queued-run-grip" });
  assert.equal(grips.length, rows.length);
  const grip2 = grips[1];
  assert.ok(grip2);
  orders.length = 0;
  act(() => {
    grip2.props.onKeyDown({ key: "ArrowUp", preventDefault: () => {} });
  });
  assert.deepEqual(orders, [["q1", "q2"]], "ArrowUp moved the row up (F18)");
  act(() => { renderer?.unmount(); });
});

test("the row itself is not draggable — only the grip is (F18)", () => {
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onReorder: () => {},
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // The sentence stays selectable: the row carries no drag of its own.
  for (const item of root.findAllByType("li")) {
    assert.notEqual(item.props.draggable, true, "the row is not a drag handle (F18)");
    assert.equal(item.props.onDragStart, undefined, "the row starts no drags (F18)");
  }
  // The grip is the one drag surface, and it is a focusable button.
  const grip = gripOf(root);
  assert.equal(grip.type, "button", "the grip is a button (F18)");
  assert.equal(grip.props.draggable, true, "the grip is the drag handle (F18)");
  act(() => { renderer?.unmount(); });
});

test("the pencil and the bin reach their handlers (F20)", () => {
  const edits: string[] = [];
  const cancels: string[] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onCancel: (runId) => cancels.push(runId),
      onEdit: (runId) => edits.push(runId),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  const editKeys = root.findAllByProps({ "aria-label": "取回输入框修改" });
  assert.equal(editKeys.length, rows.length, "an edit key per row");
  const binKeys = root.findAllByProps({ "aria-label": "移出队列" });
  assert.equal(binKeys.length, rows.length, "a bin key per row");
  assert.ok(editKeys[0] && binKeys[0]);
  act(() => {
    editKeys[0].props.onClick();
    binKeys[0].props.onClick();
  });
  assert.deepEqual(edits, ["q1"], "the pencil key reached its handler (F20)");
  assert.deepEqual(cancels, ["q1"], "the bin key reached its handler (F20)");
  act(() => { renderer?.unmount(); });
});

test("the send-now key sits before the pencil and reads as the same row of keys", () => {
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: [rows[0]!],
      onCancel: () => {},
      onEdit: () => {},
      onSendNow: () => {},
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // The order is the reader's own reading order: send now, then edit, then
  // remove. It is the reason the key was added at all — pressing the leftmost
  // key of a row is what "do this one first" looks like.
  const keys = root.findAllByProps({ className: "queued-run-actions" })[0];
  assert.ok(keys);
  const labels = keys.children
    .filter((child): child is ReactTestInstance => typeof child !== "string")
    .map((child) => child.props["aria-label"] as string);
  assert.deepEqual(labels, ["立即发送", "取回输入框修改", "移出队列"]);
  act(() => { renderer?.unmount(); });
});

test("the send-now key reaches its handler", () => {
  const sent: string[] = [];
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: rows,
      onSendNow: (runId) => sent.push(runId),
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  const keys = root.findAllByProps({ "aria-label": "立即发送" });
  assert.equal(keys.length, rows.length, "a send-now key per row");
  assert.ok(keys[1]);
  act(() => { keys[1].props.onClick(); });
  assert.deepEqual(sent, ["q2"], "the send-now key reached its handler with its own row's id");
  act(() => { renderer?.unmount(); });
});

test("without the send-now handler the row keeps its two keys", () => {
  let renderer: ReturnType<typeof create> | undefined;
  act(() => {
    renderer = create(React.createElement(QueueCard, {
      queuedRuns: [rows[0]!],
      onCancel: () => {},
      onEdit: () => {},
    }));
  });
  assert.ok(renderer);
  const root = renderer.root;

  // A read-only session passes no send-now handler. The key is absent rather
  // than drawn dead: a key that is there but never fires is worse than one the
  // reader never sees.
  assert.equal(root.findAllByProps({ "aria-label": "立即发送" }).length, 0, "no send-now key without a handler");
  assert.equal(root.findAllByProps({ "aria-label": "取回输入框修改" }).length, 1);
  assert.equal(root.findAllByProps({ "aria-label": "移出队列" }).length, 1);
  act(() => { renderer?.unmount(); });
});
