// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { useRef } from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";
import { DIALOG_FOCUSABLE, useDialogFocusTrap } from "../src/views/use-dialog-focus-trap.js";

function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

test("the focus trap is one hook, and the dialogs that had their own now use it", () => {
  // #1745 slice A: four dialogs each grew a version of this before the hook
  // existed. All three converted here must call it — the settings panel most of
  // all, since its private trap was the largest block this change deleted.
  assert.equal(typeof useDialogFocusTrap, "function", "the hook is exported");
  assert.match(DIALOG_FOCUSABLE, /button/u, "and carries the control selector the dialogs share");

  for (const path of [
    "views/SystemSettingsDialog.tsx",
    "views/settings/McpModal.tsx",
    "views/settings/SettingsModal.tsx",
    // #1745: the dialogs that only had Escape now share the same trap, so a Tab
    // cannot leave them for the page behind the backdrop.
    "views/PromptDialog.tsx",
    "views/ArtifactDialog.tsx",
    "views/evolve/EvolveRuntimeDialog.tsx",
    "views/idea/IdeaTreeOverrideDialog.tsx",
    "feedback/FeedbackDialog.tsx",
  ]) {
    const text = source(path);
    assert.match(text, /useDialogFocusTrap\(/u, `${path} uses the shared trap`);
    assert.doesNotMatch(text, /addEventListener\("keydown", trap\)/u, `${path} no longer keeps its own trap`);
  }
});

/**
 * The hook is a keyboard behaviour and this app has no DOM in its unit layer, so
 * a probe calls it against a fake panel and a fake `document` — the same shape
 * `use-dialog-escape.test.tsx` uses for the Escape stack (F2 on #1746).
 */
class FakeNode {
  readonly children: FakeNode[] = [];
  controls: FakeNode[] = [];
  focusCount = 0;
  isConnected = true;
  readonly listeners: Array<(event: unknown) => void> = [];
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  focus(): void {
    this.focusCount += 1;
    activeElement = this;
  }

  getClientRects(): Array<{ height: number; width: number }> {
    return [{ height: 24, width: 80 }];
  }

  matches(): boolean {
    return false;
  }

  /** What the hook asks before it moves the focus: is the panel already holding it? */
  contains(node: FakeNode | null): boolean {
    return node === this || this.controls.includes(node as FakeNode);
  }

  querySelectorAll(): FakeNode[] {
    return this.controls;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (type === "keydown") this.listeners.push(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const at = this.listeners.indexOf(listener);
    if (type === "keydown" && at >= 0) this.listeners.splice(at, 1);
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

/**
 * The collector imports every UT source in one process, so the stubs are put in
 * place for one case and taken out again — a module-scope replacement would
 * change the environment the sources imported after this one are collected in.
 */
function installStubs(): () => void {
  // The key is recorded as written: storing it under `act` defined or deleted a
  // different global and left the flag behind (#1746 review, F3).
  const keys = ["document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const before = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "document", { configurable: true, value: documentStub });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeNode });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  return () => {
    for (const [key, descriptor] of before) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
}

/** Mounts the hook the way a dialog does: a panel ref, and the hook pointed at it. */
async function mountProbe(
  options: { initial?: "first" | "panel"; returnFocus?: FakeNode; selfFocusFirst?: boolean } = {},
) {
  const opener = new FakeNode("opener");
  const first = new FakeNode("first");
  const middle = new FakeNode("middle");
  const last = new FakeNode("last");
  const panel = new FakeNode("panel");
  panel.controls = [first, middle, last];
  activeElement = opener;

  /**
   * A field that takes the focus the way `autoFocus` does: React applies it
   * during the commit, so a layout effect here runs before the trap's passive
   * effect and reproduces the order the real dialogs hit.
   */
  function SelfFocused({ node }: { node: FakeNode }) {
    React.useLayoutEffect(() => {
      node.focus();
    }, [node]);
    return null;
  }

  function Probe() {
    const panelRef = useRef<HTMLElement>(null);
    useDialogFocusTrap(panelRef, {
      initial: options.initial ?? "first",
      returnFocus: options.returnFocus as unknown as HTMLElement | undefined,
    });
    // No JSX: this file stays .ts so the map entry keeps pointing at it.
    return React.createElement(
      "div",
      { className: "probe-panel", ref: panelRef },
      options.selfFocusFirst === true ? React.createElement(SelfFocused, { node: first }) : null,
    );
  }

  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(Probe), {
      createNodeMock: (node: { props: Record<string, unknown> }) =>
        node.props["className"] === "probe-panel" ? panel : new FakeNode("other"),
    });
  });
  return { first, last, middle, opener, panel, view };
}

/** Deliver a Tab the way the panel's own listener would receive it. */
async function pressTab(panel: FakeNode, shiftKey: boolean, alreadyPrevented = false) {
  const event = {
    defaultPrevented: alreadyPrevented,
    key: "Tab",
    preventDefaultCalls: 0,
    preventDefault() {
      event.preventDefaultCalls += 1;
      event.defaultPrevented = true;
    },
    shiftKey,
  };
  // The hook listens on the panel when scope is "panel", which is the default.
  const listener = panel.listeners[0];
  assert.ok(listener, "the hook attached its listener to the panel");
  await act(async () => listener!(event));
  return event;
}

test("the trap focuses in on open, wraps both ways, and gives the focus back on close", async () => {
  const restore = installStubs();
  const stage = await mountProbe();
  try {
    assert.equal(activeElement, stage.first, "the first control takes the focus on open");

    activeElement = stage.last;
    const forward = await pressTab(stage.panel, false);
    assert.equal(forward.defaultPrevented, true, "Tab at the last control is the hook's");
    assert.equal(activeElement, stage.first, "and wraps to the first");

    activeElement = stage.first;
    const backward = await pressTab(stage.panel, true);
    assert.equal(backward.defaultPrevented, true, "Shift+Tab at the first control is the hook's");
    assert.equal(activeElement, stage.last, "and wraps to the last");

    // A key another layer has already claimed is left alone. The active element
    // is `first` and the key is Shift+Tab, which is exactly the case the shift
    // branch would wrap: without the `defaultPrevented` guard the focus would
    // land on `last`, so this pins the ordering the settings panel relies on.
    activeElement = stage.first;
    const claimed = await pressTab(stage.panel, true, true);
    assert.equal(claimed.defaultPrevented, true, "the claim is not undone");
    assert.equal(activeElement, stage.first, "and the focus does not move out from under the claim");
    assert.equal(claimed.preventDefaultCalls, 0, "the hook did not claim the key a second time");
  } finally {
    await act(async () => stage.view.unmount());
    restore();
  }
  assert.equal(activeElement, stage.opener, "closing hands the focus back to the opener");
});

test("a panel that wants the keyboard itself takes the focus, not its first control", async () => {
  const restore = installStubs();
  const stage = await mountProbe({ initial: "panel" });
  try {
    assert.equal(activeElement, stage.panel, "the panel holds the focus");
    // From the panel itself, Tab wraps to the first control rather than leaving.
    const forward = await pressTab(stage.panel, false);
    assert.equal(forward.defaultPrevented, true);
    assert.equal(activeElement, stage.first, "and Tab enters the dialog's first control");
  } finally {
    await act(async () => stage.view.unmount());
    restore();
  }
});

test("a field the dialog focused itself keeps the focus, and closing still returns it to the opener", async () => {
  const restore = installStubs();
  const stage = await mountProbe({ selfFocusFirst: true });
  try {
    // The probe's layout effect focused `first` the way `autoFocus` does, after
    // the commit and before the trap's effect. The trap has to leave it alone:
    // moving on to `controls()[0]` would be the same element here, so the count
    // is what tells the two paths apart.
    assert.equal(activeElement, stage.first, "the field keeps the focus it was given");
    assert.equal(stage.first.focusCount, 1, "and the trap did not focus a control of its own choosing");
  } finally {
    await act(async () => stage.view.unmount());
    restore();
  }
  assert.equal(activeElement, stage.opener, "closing returns the focus to the opener, not to the field");
});

test("each newly wired dialog can take the focus itself and names the ref (#1745)", () => {
  for (const path of [
    "views/PromptDialog.tsx",
    "views/ArtifactDialog.tsx",
    "views/evolve/EvolveRuntimeDialog.tsx",
    "views/idea/IdeaTreeOverrideDialog.tsx",
    "feedback/FeedbackDialog.tsx",
  ]) {
    const text = source(path);
    assert.match(text, /ref=\{panel\}/u, `${path} attaches the trap's ref to its surface`);
    assert.match(text, /tabIndex=\{-1\}/u, `${path} lets its surface take the focus`);
    assert.match(text, /role="dialog"/u, `${path} is still a dialog`);
  }
});
