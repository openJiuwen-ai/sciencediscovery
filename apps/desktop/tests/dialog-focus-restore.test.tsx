// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React, { useLayoutEffect } from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";
import { ConfirmDialog } from "../src/views/ConfirmDialog.js";
import { PromptDialog } from "../src/views/PromptDialog.js";
import { useRestoreFocus } from "../src/views/use-restore-focus.js";
import { readFileSync } from "node:fs";

/**
 * `apps/desktop` has no DOM in the unit layer. The dialogs read
 * `document.activeElement` on mount and focus it again on unmount, so the two
 * members they touch are stood in for here — per case, and put back after, so
 * the collector's global is not changed for the sources that follow.
 */
class FakeNode {
  focusCount = 0;
  isConnected = true;
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  focus(): void {
    this.focusCount += 1;
    activeElement = this;
  }
}

let activeElement: FakeNode | null = null;

function installDocument(): () => void {
  const before = {
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    HTMLElement: Object.getOwnPropertyDescriptor(globalThis, "HTMLElement"),
    IS_REACT_ACT_ENVIRONMENT: Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT"),
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      get activeElement(): FakeNode | null {
        return activeElement;
      },
      addEventListener() {},
      // The one-field dialog and the artifact dialog portal into the body; a
      // container with the element shape is enough for the renderer to accept.
      body: { nodeType: 1 },
      removeEventListener() {},
    },
  });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeNode });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  return () => {
    for (const [key, descriptor] of Object.entries(before)) {
      if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
}

const noop = () => {};

test("a confirmation gives the focus back to what opened it", async () => {
  const restore = installDocument();
  const opener = new FakeNode("opener");
  activeElement = opener;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      React.createElement(ConfirmDialog, {
        onDismiss: noop,
        request: { accept: "删除", body: "正文", eyebrow: "", onAccept: noop, title: "确定吗？" },
      }),
    );
  });
  try {
    assert.equal(opener.focusCount, 0, "nothing happens while it is open");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
  assert.equal(opener.focusCount, 1, "closing puts the focus back");
});

test("a confirmation whose opener is gone leaves the focus where the caller says", async () => {
  const restore = installDocument();
  const opener = new FakeNode("deleted-row");
  opener.isConnected = false;
  const list = new FakeNode("list");
  activeElement = opener;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      React.createElement(ConfirmDialog, {
        onDismiss: noop,
        request: { accept: "删除", body: "正文", eyebrow: "", onAccept: noop, title: "确定吗？" },
        restoreFocus: () => list,
      }),
    );
  });
  try {
    assert.equal(list.focusCount, 0);
  } finally {
    await act(async () => view.unmount());
    restore();
  }
  assert.equal(opener.focusCount, 0, "a node that is gone is not focused");
  assert.equal(list.focusCount, 1, "the fallback takes it instead");
});

/** A probe: the hook on its own, which is what the two portalled dialogs use. */
async function mountProbe(fallback?: () => FakeNode | null) {
  function Probe() {
    useRestoreFocus(fallback);
    return React.createElement("div", { className: "probe" });
  }
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(Probe));
  });
  return view;
}

test("the hook puts the focus back on a live opener, and only on the live one", async () => {
  const restore = installDocument();
  try {
    const opener = new FakeNode("opener");
    activeElement = opener;
    const view = await mountProbe();
    await act(async () => view.unmount());
    assert.equal(opener.focusCount, 1, "a live opener takes the focus back");

    const gone = new FakeNode("deleted");
    gone.isConnected = false;
    const list = new FakeNode("list");
    activeElement = gone;
    const second = await mountProbe(() => list);
    await act(async () => second.unmount());
    assert.equal(gone.focusCount, 0, "a removed opener is not focused");
    assert.equal(list.focusCount, 1, "the fallback is");
  } finally {
    restore();
  }
});

test("the two portalled dialogs ask the hook for the focus back", () => {
  // `PromptDialog` and `ArtifactDialog` render through `createPortal` into
  // `document.body`, and the unit layer has no DOM to portal into — their own
  // suites already say so (tests/TEST-PLAN.md). What is asserted here is that
  // both ask the shared hook, which the cases above pin; the browser half is
  // the e2e run, not this file.
  for (const path of ["views/PromptDialog.tsx", "views/ArtifactDialog.tsx"]) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
    assert.match(source, /useRestoreFocus\(restoreFocus\)/u, `${path} restores the opener`);
    assert.match(source, /restoreFocus\?: \(\) => HTMLElement \| null \| undefined/u, `${path} can name a fallback`);
  }
});

test("the new-project dialog keeps the focus rules it inherited from the prompt", () => {
  // #2142 moved project creation from PromptDialog to NewProjectDialog when the
  // optional local folder arrived. The focus rules travel with the dialog, not
  // with the older component: without the trap and the restore, Escape left the
  // focus on <body> — the merge-queue e2e case caught exactly that.
  const source = readFileSync(new URL("../src/views/NewProjectDialog.tsx", import.meta.url), "utf8");
  assert.match(source, /useRestoreFocus\(restoreFocus\);/u, "it gives the focus back, with a fallback for a gone opener");
  assert.match(source, /useDialogFocusTrap\(panel\)/u, "it keeps Tab inside");
  assert.match(source, /tabIndex=\{-1\}/u, "its panel can take the focus itself");
  assert.match(source, /aria-modal="true"/u, "it declares itself modal, as the other panels do");
  assert.match(source, /restoreFocus\?: \(\) => HTMLElement \| null \| undefined/u, "it can be told where the focus goes");
  const picker = readFileSync(new URL("../src/views/ProjectPicker.tsx", import.meta.url), "utf8");
  assert.match(picker, /restoreFocus=\{\(\) => trigger\.current\}/u, "the composer chip names itself as the fallback");
});

test("the confirmation announces itself as a modal dialog named by its title", async () => {
  // #1863: the other fourteen dialogs carry aria-modal; these two only had
  // role="dialog", so assistive technology had no reason to treat the page
  // behind as inert while they were open.
  const restore = installDocument();
  activeElement = new FakeNode("opener");
  let view: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      view = create(
        React.createElement(ConfirmDialog, {
          onDismiss: noop,
          request: { accept: "删除", body: "正文", eyebrow: "", onAccept: noop, title: "确定吗？" },
        }),
      );
    });
    const panel = view!.root.find((node) => String(node.props["className"] ?? "").includes("confirm-dialog"));
    assert.equal(panel.props["role"], "dialog", "the panel is a dialog");
    assert.equal(panel.props["aria-modal"], "true", "and says it is modal");
    assert.equal(panel.props["aria-labelledby"], "confirm-title", "named by its own title");
    assert.equal(view!.root.find((node) => node.props["id"] === "confirm-title").children.join(""), "确定吗？");
  } finally {
    if (view) await act(async () => view!.unmount());
    restore();
  }
});

test("the one-field dialog carries the same semantics", () => {
  // It renders through `createPortal` into `document.body`, which the unit layer
  // has no DOM for (the file's other cases say so), so the markup contract is
  // read from the source; the confirmation above pins the behaviour.
  const source = readFileSync(new URL("../src/views/PromptDialog.tsx", import.meta.url), "utf8");
  assert.match(source, /aria-modal="true"/u, "the field dialog says it is modal");
  assert.match(source, /aria-labelledby="prompt-title"/u, "and is named by its title");
  assert.match(source, /<h2 id="prompt-title">/u, "the title it points at exists");
});

test("a dialog that focuses its own field on mount still returns the focus to the opener", async () => {
  // F1/F3: `autoFocus` moves the focus during commit, and a child's effects run
  // before its parent's. Capturing in an effect would therefore remember the
  // dialog's own field; the hook captures while rendering instead.
  const restore = installDocument();
  const opener = new FakeNode("rename-button");
  const field = new FakeNode("dialog-field");
  activeElement = opener;

  function Field() {
    useLayoutEffect(() => field.focus(), []);
    return React.createElement("input", { className: "auto-focused" });
  }
  function Probe() {
    useRestoreFocus();
    return React.createElement("div", null, React.createElement(Field));
  }

  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(Probe));
  });
  try {
    assert.equal(activeElement, field, "the dialog took the focus for itself");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
  assert.equal(opener.focusCount, 1, "closing still puts it back on the opener");
  assert.equal(field.focusCount, 1, "not on the field that was about to unmount");
});
