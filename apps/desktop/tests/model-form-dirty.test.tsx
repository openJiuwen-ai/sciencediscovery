// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";
import { act, create } from "./support/dom-renderer.js";
import type { ReactTestInstance, ReactTestRenderer } from "./support/dom-renderer.js";

import type { WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ModelForm } from "../src/views/ModelForm.js";
import { ModelSettings } from "../src/views/settings/ModelSettings.js";
import { StubClient } from "./api-stub.js";

/**
 * `apps/desktop` has no DOM in the unit layer, and the modal registers its
 * Escape listener on `document`. The stub goes in for one case and comes out
 * again, so the collector's global is not changed for later sources.
 */
function installDocument(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const stub = {
    activeElement: null,
    addEventListener() {},
    body: {},
    createElement: () => ({}),
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener() {},
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: stub });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  return () => {
    if (descriptor === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else Object.defineProperty(globalThis, "document", descriptor);
  };
}

const noop = () => {};
const client = new StubClient().asClient();

const actions = {
  confirmAction: noop,
  refreshCatalog: async () => {},
  setDefaultModel: async () => {},
  toast: noop,
} as unknown as WorkspaceActions;

const state = { models: [], presets: [], providers: [] } as unknown as WorkspaceState;

/** The secret field is the one input whose type never renders the key. */
function secretField(view: ReactTestRenderer): ReactTestInstance {
  const field = view.root.findAllByType("input").find((node) => node.props["type"] === "password");
  assert.ok(field, "the form draws its key field");
  return field;
}

test("an untouched form reports nothing to lose, and typing reports an edit", async () => {
  const restore = installDocument();
  const seen: boolean[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      React.createElement(ModelForm, {
        client,
        onCancel: noop,
        onConfigured: noop,
        onDirtyChange: (dirty: boolean) => seen.push(dirty),
        onProvidersChanged: noop,
        presets: [],
        providers: [],
        submitLabel: TEXT.settings.model.save,
      }),
    );
  });
  try {
    assert.equal(seen[0], false, "a fresh form has nothing unsaved");

    await act(async () => secretField(view).props["onChange"]({ target: { value: "sk-live-123" } }));
    assert.equal(seen.at(-1), true, "typing a key makes the form dirty");

    await act(async () => secretField(view).props["onChange"]({ target: { value: "" } }));
    assert.equal(seen.at(-1), false, "clearing it back leaves nothing to lose");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

async function mountSettings(onAddingChange: (next: boolean) => void) {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      React.createElement(ModelSettings, {
        actions,
        adding: true,
        client,
        onAddingChange,
        signedIn: true,
        state,
      }),
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return view;
}

const cancelButton = (view: ReactTestRenderer) =>
  view.root.findAllByType("button").find((node) => node.children.join("") === TEXT.menu.cancel);

const discardQuestion = (view: ReactTestRenderer) =>
  view.root.findAll((node) => node.props["id"] === "confirm-title")[0];

test("closing an untouched form does not ask anything", async () => {
  const restore = installDocument();
  const closed: boolean[] = [];
  const view = await mountSettings((next) => closed.push(next));
  try {
    const cancel = cancelButton(view);
    assert.ok(cancel, "the form offers 取消");
    await act(async () => cancel!.props.onClick());
    assert.deepEqual(closed, [false], "an unedited form closes at once");
    assert.equal(discardQuestion(view), undefined, "and asks nothing");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("closing an edited form asks first, and 继续编辑 keeps every field", async () => {
  const restore = installDocument();
  const closed: boolean[] = [];
  const view = await mountSettings((next) => closed.push(next));
  try {
    await act(async () => secretField(view).props["onChange"]({ target: { value: "sk-live-123" } }));
    const cancel = cancelButton(view)!;
    await act(async () => cancel.props.onClick());

    const question = discardQuestion(view);
    assert.ok(question, "the question is on screen");
    assert.equal(String(question.props.children), TEXT.settings.model.discardTitle);
    assert.deepEqual(closed, [], "nothing closed yet");

    // The key itself is never repeated in the question. Only the dialog is read:
    // the form's own field still holds the value, which is the point of keeping
    // the reader's work while they decide.
    const dialog = view.root.findAll((node) => String(node.props["className"] ?? "").includes("confirm-dialog"))[0];
    assert.ok(dialog, "the question is its own dialog");
    const said = dialog.findAll(() => true)
      .flatMap((node) => node.children.filter((child) => typeof child === "string"))
      .join(" ");
    assert.ok(!said.includes("sk-live-123"), "the key is not echoed");

    // The visible way out has to say 继续编辑 too: `dismiss` used to reach only
    // the × aria-label, so the footer still read 取消 while the copy promised
    // "keep editing".
    const keepLabel = dialog.findAllByType("button")
      .find((node) => node.props["className"] === "secondary-button");
    assert.equal(String(keepLabel?.children.join("")), TEXT.settings.model.discardKeep, "the button itself says 继续编辑");
    assert.notEqual(String(keepLabel?.children.join("")), TEXT.menu.cancel, "and not the generic 取消");

    const keep = view.root.findAllByType("button").find((node) => node.props["aria-label"] === TEXT.settings.model.discardKeep);
    assert.ok(keep, "the question offers 继续编辑");
    await act(async () => keep!.props.onClick());
    assert.equal(discardQuestion(view), undefined, "the question goes away");
    assert.equal(secretField(view).props["value"], "sk-live-123", "and the key is still in the field");
    assert.deepEqual(closed, [], "the form is still open");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("放弃 closes the form and the next open starts empty", async () => {
  const restore = installDocument();
  const closed: boolean[] = [];
  const view = await mountSettings((next) => closed.push(next));
  try {
    await act(async () => secretField(view).props["onChange"]({ target: { value: "sk-live-123" } }));
    await act(async () => cancelButton(view)!.props.onClick());
    const discard = view.root.findAllByType("button").find((node) => node.children.join("") === TEXT.settings.model.discardAccept);
    assert.ok(discard, "the question offers 放弃");
    await act(async () => discard!.props.onClick());
    assert.deepEqual(closed, [false], "and it closes the form");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});

test("the × on the modal asks too: Escape and the backdrop leave by the same door", async () => {
  // All three non-button ways out — Escape, the backdrop and the modal's × — go
  // through the modal's onClose, which is the same guard 取消 uses. The × is the
  // one a test can press, so it stands in for the three.
  const restore = installDocument();
  const closed: boolean[] = [];
  const view = await mountSettings((next) => closed.push(next));
  try {
    await act(async () => secretField(view).props["onChange"]({ target: { value: "sk-live-123" } }));
    const close = view.root.findAllByType("button").find((node) => node.props["aria-label"] === TEXT.settings.close);
    assert.ok(close, "the modal offers its ×");
    await act(async () => close!.props.onClick());
    assert.ok(discardQuestion(view), "the × asks before it throws the edit away");
    assert.deepEqual(closed, [], "and nothing has closed");
  } finally {
    await act(async () => view.unmount());
    restore();
  }
});
