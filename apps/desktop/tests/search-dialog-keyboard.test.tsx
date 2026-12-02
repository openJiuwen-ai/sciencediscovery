// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { SearchDialog } from "../src/views/SearchDialog.js";

/**
 * `apps/desktop` has no DOM (tests/TEST-PLAN.md), so the browser objects the
 * dialog leans on are stood in for here, the way `settings-row-menu.test.tsx`
 * does for the MCP menu: the component's own handler is driven, and the stubs
 * record who took the focus and which nodes went inert.
 *
 * The browser-level half of the same behaviour is in the frames attached to the
 * pull request (40 Tabs stay inside the panel, six nodes inert).
 */
class FakeNode {
  readonly children: FakeNode[] = [];
  controls: FakeNode[] = [];
  focusCount = 0;
  inert = false;
  parentElement: FakeNode | null = null;
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  append(child: FakeNode): FakeNode {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  focus(): void {
    this.focusCount += 1;
    activeElement = this;
  }

  getClientRects(): Array<{ height: number; width: number }> {
    return [{ height: 24, width: 80 }];
  }

  hasAttribute(name: string): boolean {
    return name === "inert" && this.inert;
  }

  querySelectorAll(): FakeNode[] {
    return this.controls;
  }

  removeAttribute(name: string): void {
    if (name === "inert") this.inert = false;
  }

  setAttribute(name: string): void {
    if (name === "inert") this.inert = true;
  }
}

let activeElement: FakeNode | null = null;
const documentStub = {
  get activeElement(): FakeNode | null {
    return activeElement;
  },
  addEventListener() {},
  removeEventListener() {},
};
Object.defineProperty(globalThis, "document", { configurable: true, value: documentStub });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeNode });

interface Stage {
  close: FakeNode;
  field: FakeNode;
  kindAll: FakeNode;
  kindProject: FakeNode;
  opener: FakeNode;
  overlay: FakeNode;
  panel: FakeNode;
  root: FakeNode;
  siblingA: FakeNode;
  siblingB: FakeNode;
  view: ReactTestRenderer;
}

const noop = () => {};

/** The tree a modal search sits in: a panel inside an overlay inside a page. */
async function mount(): Promise<Stage> {
  const opener = new FakeNode("opener");
  const field = new FakeNode("field");
  const close = new FakeNode("close");
  const kindAll = new FakeNode("kind-all");
  const kindProject = new FakeNode("kind-project");
  const panel = new FakeNode("panel");
  const overlay = new FakeNode("overlay");
  const siblingA = new FakeNode("behind-a");
  const siblingB = new FakeNode("behind-b");
  const root = new FakeNode("root");
  panel.controls = [field, close, kindAll, kindProject];
  overlay.append(panel);
  root.append(overlay);
  root.append(siblingA);
  root.append(siblingB);

  activeElement = opener;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <SearchDialog
        kind="all"
        onClose={noop}
        onKind={noop}
        onPick={noop}
        onQuery={noop}
        onRetry={noop}
        query=""
      />,
      {
        createNodeMock: (node) => {
          if (node.props["className"] === "search-panel") return panel;
          if (node.props["className"] === "search-panel-input") return field;
          return new FakeNode("other");
        },
      },
    );
  });
  return { close, field, kindAll, kindProject, opener, overlay, panel, root, siblingA, siblingB, view };
}

/** Press Tab on the panel, as the browser would deliver it. */
async function tab(stage: Stage, shiftKey: boolean): Promise<{ defaultPrevented: boolean }> {
  const event = {
    defaultPrevented: false,
    key: "Tab",
    shiftKey,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  const panel = stage.view.root.findByProps({ className: "search-panel" });
  await act(async () => {
    panel.props["onKeyDown"](event);
  });
  return event;
}

test("opening the search puts the caret in the field and takes the page behind out of reach", async () => {
  const stage = await mount();
  try {
    assert.equal(activeElement, stage.field, "the field holds the focus on open");
    assert.ok(stage.field.focusCount >= 1, "the field was focused, not merely active");

    // Everything outside the dialog's own ancestor chain cannot take the focus.
    assert.equal(stage.siblingA.inert, true, "the first page sibling is inert");
    assert.equal(stage.siblingB.inert, true, "the second page sibling is inert");
    assert.equal(stage.overlay.inert, false, "the dialog's own ancestor is not");
    assert.equal(stage.panel.inert, false, "and neither is the panel");
  } finally {
    await act(async () => stage.view.unmount());
  }
});

test("Tab on the last control comes back to the first, and Shift+Tab on the first goes to the last", async () => {
  const stage = await mount();
  try {
    activeElement = stage.kindProject;
    const forward = await tab(stage, false);
    assert.equal(forward.defaultPrevented, true, "the wrap is the dialog's, not the browser's");
    assert.equal(activeElement, stage.field, "Tab on the last control lands on the field");

    activeElement = stage.field;
    const backward = await tab(stage, true);
    assert.equal(backward.defaultPrevented, true, "the backward wrap is the dialog's too");
    assert.equal(activeElement, stage.kindProject, "Shift+Tab on the field lands on the last control");

    // What the reader feels: with the browser moving between controls on its
    // own, only the two ends are the dialog's business, so Tab never leaves it.
    const controls = [stage.field, stage.close, stage.kindAll, stage.kindProject];
    activeElement = stage.field;
    for (let press = 0; press < 12; press += 1) {
      const moved = await tab(stage, false);
      if (!moved.defaultPrevented) {
        const index = controls.indexOf(activeElement as FakeNode);
        activeElement = controls[(index + 1) % controls.length]!;
      }
      assert.ok(controls.includes(activeElement as FakeNode), `press ${press + 1} stayed inside the dialog`);
    }
  } finally {
    await act(async () => stage.view.unmount());
  }
});

test("Tab between two controls is left to the browser, so one press moves one control", async () => {
  const stage = await mount();
  try {
    activeElement = stage.close;
    const forward = await tab(stage, false);
    assert.equal(forward.defaultPrevented, false, "a middle control keeps the browser's own order");
    assert.equal(activeElement, stage.close, "nothing is moved by the dialog");

    activeElement = stage.kindAll;
    const backward = await tab(stage, true);
    assert.equal(backward.defaultPrevented, false);
    assert.equal(activeElement, stage.kindAll);
  } finally {
    await act(async () => stage.view.unmount());
  }
});

test("closing gives the focus back to the magnifier that opened it, and undoes the inert nodes", async () => {
  const stage = await mount();
  assert.equal(activeElement, stage.field);
  await act(async () => stage.view.unmount());
  assert.equal(activeElement, stage.opener, "the focus returns to whatever opened the search");
  assert.equal(stage.siblingA.inert, false, "the page behind is reachable again");
  assert.equal(stage.siblingB.inert, false);
});
