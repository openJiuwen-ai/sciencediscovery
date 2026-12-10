// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";
import type { WorkbenchSearchResponse, WorkbenchSearchResult } from "../src/api/types.js";
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { SearchDialog } from "../src/views/SearchDialog.js";
import { Sidebar } from "../src/views/Sidebar.js";
import { enterDialog, hasOpenDialog, hasOpenSurface, leaveDialog } from "../src/views/dialog-escape.js";

/**
 * `apps/desktop` has no DOM (tests/TEST-PLAN.md), so the browser objects these
 * views lean on are stood in for here, the way `settings-row-menu.test.tsx` does
 * for the MCP menu: the component's own handler is driven, and the stubs record
 * who took the focus, which nodes went inert, and which window-level keys fired.
 *
 * The browser-level half of the same behaviour is in the frames attached to the
 * pull request (40 Tabs stay inside the panel, six nodes inert).
 */
class FakeNode {
  readonly children: FakeNode[] = [];
  controls: FakeNode[] = [];
  focusCount = 0;
  inert = false;
  /** A node still in the document, as an opener is while the dialog is open;
   *  a list refresh can take it out, which the dialog checks before focusing. */
  isConnected = true;
  parentElement: FakeNode | null = null;
  /** `aria-modal="true"`, as a surface that declares itself modal but draws on
   *  no backdrop class (the evolve candidate inspector) reports. */
  ariaModal = "";
  readonly name: string;
  readonly className: string;

  constructor(name: string, className = "") {
    this.name = name;
    this.className = className;
  }

  /** `.a, .b` and `[aria-modal="true"]` against this node, as the browser would. */
  matches(selector: string): boolean {
    return selector.split(",").map((part) => part.trim()).some((part) => {
      if (part === '[aria-modal="true"]') return this.ariaModal === "true";
      const classes = this.className.split(/\s+/u).filter(Boolean).map((cls) => `.${cls}`);
      return classes.includes(part);
    });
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
const windowKeys: Array<(event: unknown) => void> = [];
let openSurface: FakeNode | null = null;
const documentStub = {
  get activeElement(): FakeNode | null {
    return activeElement;
  },
  addEventListener(type: string, listener: (event: unknown) => void) {
    if (type === "keydown") windowKeys.push(listener);
  },
  removeEventListener(type: string, listener: (event: unknown) => void) {
    const at = windowKeys.indexOf(listener);
    if (type === "keydown" && at >= 0) windowKeys.splice(at, 1);
  },
  /** What `hasOpenSurface` asks: is a dialog layer drawn anywhere? */
  querySelector(selector: string): FakeNode | null {
    return openSurface !== null && openSurface.matches(selector) ? openSurface : null;
  },
};
Object.defineProperty(globalThis, "document", { configurable: true, value: documentStub });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeNode });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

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
  modal: FakeNode;
  view: ReactTestRenderer;
}

const noop = () => {};

/** The tree a modal search sits in: a panel inside an overlay inside a page. */
async function mount(over: {
  error?: string;
  onPick?: (result: WorkbenchSearchResult) => void;
  query?: string;
  results?: WorkbenchSearchResponse;
} = {}): Promise<Stage> {
  const opener = new FakeNode("opener");
  const field = new FakeNode("field");
  const close = new FakeNode("close");
  const kindAll = new FakeNode("kind-all");
  const kindProject = new FakeNode("kind-project");
  const panel = new FakeNode("panel");
  const overlay = new FakeNode("overlay");
  const siblingA = new FakeNode("behind-a");
  const siblingB = new FakeNode("behind-b");
  // A dialog layer drawn beside the search overlay: the settings page.
  const modal = new FakeNode("settings", "config-backdrop");
  const root = new FakeNode("root");
  panel.controls = [field, close, kindAll, kindProject];
  overlay.append(panel);
  root.append(overlay);
  root.append(siblingA);
  root.append(siblingB);
  root.append(modal);

  activeElement = opener;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <SearchDialog
        error={over.error}
        kind="all"
        onClose={noop}
        onKind={noop}
        onPick={over.onPick ?? noop}
        onQuery={noop}
        onRetry={noop}
        query={over.query ?? ""}
        results={over.results}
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
  return { close, field, kindAll, kindProject, modal, opener, overlay, panel, root, siblingA, siblingB, view };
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

    // Everything outside the dialog's own ancestor chain cannot take the focus...
    assert.equal(stage.siblingA.inert, true, "the first page sibling is inert");
    assert.equal(stage.siblingB.inert, true, "the second page sibling is inert");
    assert.equal(stage.overlay.inert, false, "the dialog's own ancestor is not");
    assert.equal(stage.panel.inert, false, "and neither is the panel");
    // ...except a layer that is itself a dialog: making the settings page inert
    // because a search opened over it would leave a visible surface unusable.
    assert.equal(stage.modal.inert, false, "another dialog layer is left alone");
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

test("an opener that left the document while the search was open is not focused", async () => {
  // A session switch or a list refresh can remove the magnifier (or a row's
  // `⋯` button) while the dialog is up. Focusing a detached node is a no-op
  // that drops the focus on `body`, so the dialog asks first.
  const stage = await mount();
  try {
    stage.opener.isConnected = false;
    stage.opener.focusCount = 0;
  } finally {
    await act(async () => stage.view.unmount());
  }
  assert.equal(stage.opener.focusCount, 0, "a detached opener is not focused");
  assert.equal(stage.siblingA.inert, false, "the page is still handed back");
});

test("picking a hit leaves the focus where the reader is going, not back on the opener", async () => {
  const picked: WorkbenchSearchResult[] = [];
  const stage = await mount({
    onPick: (result) => picked.push(result),
    query: "crystal",
    results: {
      hasMore: false,
      limit: 20,
      offset: 0,
      results: [
        { detail: "", id: "session:s1", kind: "session", label: "晶体实验", projectId: "p1", updatedAt: "2026-01-03T00:00:00.000Z" } as WorkbenchSearchResult,
      ],
      total: 1,
    },
  });
  try {
    const row = stage.view.root.findByProps({ className: "search-hit" });
    await act(async () => row.props["onClick"]());
    assert.equal(picked.length, 1, "the hit is handed to the app");
    await act(async () => stage.view.unmount());
    assert.notEqual(activeElement, stage.opener, "the focus does not jump back to the magnifier");
    assert.equal(stage.siblingA.inert, false, "the page is still handed back");
  } finally {
    // The case unmounts the dialog itself; unmounting twice would throw.
  }
});

test("Cmd/Ctrl+K does not open the search over a dialog that is already open", async () => {
  const actions = { createProject: async () => {}, newSession: () => {}, openSession: async () => {} } as unknown as WorkspaceActions;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let view: ReactTestRenderer | undefined;
  const sidebar = () => (
    <Sidebar actions={actions} onSearch={() => {}} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} />
  );
  const press = async () => {
    const event = {
      ctrlKey: true,
      defaultPrevented: false,
      key: "k",
      metaKey: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    await act(async () => {
      for (const listener of [...windowKeys]) listener(event);
    });
    return event;
  };
  const overlay = () => (view ? view.root.findAll((node) => node.props["className"] === "search-overlay").length : 0);
  try {
    await act(async () => {
      view = create(sidebar());
    });
    const open = await press();
    assert.equal(overlay(), 1, "with nothing above it, the shortcut opens the search");
    assert.equal(open.defaultPrevented, true, "and takes the key");

    await act(async () => view!.unmount());
    view = undefined;

    // 设置 does not register in the shared stack; it is found in the document.
    openSurface = new FakeNode("settings", "config-backdrop");
    try {
      assert.equal(hasOpenSurface(), true, "the settings surface is seen");
      await act(async () => {
        view = create(sidebar());
      });
      const blockedBySurface = await press();
      assert.equal(overlay(), 0, "no search behind the settings page");
      assert.equal(blockedBySurface.defaultPrevented, false, "the key stays with it");
    } finally {
      openSurface = null;
      if (view !== undefined) {
        const open = view;
        view = undefined;
        await act(async () => open.unmount());
      }
    }

    // A surface that only declares itself modal: the evolve candidate inspector
    // portals `.evolve-source-backdrop` with `aria-modal="true"` and neither
    // backdrop class, which the narrower list used to miss (#1732 review, F7).
    openSurface = new FakeNode("inspector");
    openSurface.ariaModal = "true";
    try {
      assert.equal(hasOpenSurface(), true, "an aria-modal surface is seen");
      await act(async () => {
        view = create(sidebar());
      });
      const blockedByModalLayer = await press();
      assert.equal(overlay(), 0, "no search behind the inspector");
      assert.equal(blockedByModalLayer.defaultPrevented, false, "the key stays with it");
    } finally {
      openSurface = null;
      if (view !== undefined) {
        const open = view;
        view = undefined;
        await act(async () => open.unmount());
      }
    }

    const token = enterDialog();
    try {
      assert.equal(hasOpenDialog(), true, "a dialog is open");
      await act(async () => {
        view = create(sidebar());
      });
      const blocked = await press();
      assert.equal(overlay(), 0, "the search does not mount under the open dialog");
      assert.equal(blocked.defaultPrevented, false, "and the key is left to the dialog");
    } finally {
      leaveDialog(token);
      assert.equal(hasOpenDialog(), false, "and the stack is empty again");
    }

    // A surface the reader is *in* rather than under — the full-screen reading
    // mode — keeps its Escape rank but must not block the shortcut: the palette
    // is what stands that mode down (#1732 queue review, panel-fullscreen.spec).
    const readingMode = enterDialog(false);
    try {
      assert.equal(hasOpenDialog(), false, "the reading mode is not a dialog over the page");
      await act(async () => {
        view = create(sidebar());
      });
      const opened = await press();
      assert.equal(overlay(), 1, "the palette opens over the reading mode");
      assert.equal(opened.defaultPrevented, true, "and the shortcut is taken");
    } finally {
      leaveDialog(readingMode);
    }
  } finally {
    if (view !== undefined) {
      const open = view;
      view = undefined;
      await act(async () => open.unmount());
    }
    globalThis.fetch = realFetch;
    windowKeys.length = 0;
  }
});

/** Deliver a key to the field, the way the browser does while the reader walks
 *  the list: the focus stays in the input and `aria-activedescendant` moves. */
async function pressKey(view: ReactTestRenderer, key: string) {
  const field = view.root.findByProps({ className: "search-panel-input" });
  const event = {
    defaultPrevented: false,
    key,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  await act(async () => field.props["onKeyDown"](event));
  return event;
}

const TWO_HITS = {
  hasMore: false,
  limit: 20,
  offset: 0,
  results: [
    { detail: "p1", id: "s1", kind: "session", label: "晶体实验", projectId: "p1", updatedAt: "2026-01-03T00:00:00.000Z" },
    { detail: "p1", id: "f1", kind: "artifact", label: "figure.png", projectId: "p1", updatedAt: "2026-01-04T00:00:00.000Z" },
  ],
  total: 2,
} as unknown as WorkbenchSearchResponse;

test("the field points at the highlighted hit instead of moving the focus into the list", async () => {
  // #1791: ArrowDown only changed a React state, so a screen reader had no way
  // to know which row was highlighted. The field is a combobox now and names the
  // row with aria-activedescendant; the focus itself never leaves the input.
  const picked: WorkbenchSearchResult[] = [];
  const stage = await mount({ onPick: (hit) => picked.push(hit), query: "晶体", results: TWO_HITS });
  try {
    const field = () => stage.view.root.findByProps({ className: "search-panel-input" }).props;
    assert.equal(field()["role"], "combobox", "the field is the combobox");
    assert.equal(field()["aria-autocomplete"], "list");
    assert.equal(field()["aria-controls"], "search-results");
    assert.equal(field()["aria-expanded"], true, "a drawn list means expanded");
    assert.equal(field()["aria-activedescendant"], undefined, "nothing is highlighted at rest");

    await pressKey(stage.view, "ArrowDown");
    assert.equal(field()["aria-activedescendant"], "search-option-session-s1", "the first hit is named");
    const first = stage.view.root.findByProps({ id: "search-option-session-s1" });
    assert.equal(first.props["role"], "option");
    assert.equal(first.props["aria-selected"], true, "and reads as selected");

    await pressKey(stage.view, "ArrowUp");
    assert.equal(field()["aria-activedescendant"], "search-option-artifact-f1", "the walk wraps backwards");
    assert.equal(
      stage.view.root.findByProps({ id: "search-option-artifact-f1" }).props["aria-selected"],
      true,
    );
    assert.equal(first.props["aria-selected"], false, "only one row is selected at a time");

    // Enter acts on that row, as before.
    await pressKey(stage.view, "Enter");
    assert.equal(picked.length, 1);
    assert.equal(picked[0]!.id, "f1", "Enter picks the highlighted hit");

    // One listbox, one id per option.
    const listbox = stage.view.root.findAll((node) => node.props["role"] === "listbox");
    assert.equal(listbox.length, 1, "one list");
    // A listbox owns only option and group children: each kind is one labelled
    // group, and no other wrapper sits between them and the listbox.
    const groups = listbox[0]!.children.filter((child) => typeof child !== "string");
    assert.equal(groups.length, 2, "one group per kind");
    for (const group of groups) {
      assert.equal(group.props["role"], "group", "a kind is a group");
      assert.ok(String(group.props["aria-label"] ?? "").length > 0, "and the group has a name");
    }
    const options = stage.view.root.findAll((node) => node.props["role"] === "option");
    assert.equal(options.length, 2);
    const ids = new Set(options.map((node) => node.props["id"]));
    assert.equal(ids.size, 2, "ids are unique");
  } finally {
    await act(async () => stage.view.unmount());
  }
});

test("no list means no listbox: an empty answer, a failure or an untouched field", async () => {
  for (const state of [
    { label: "empty answer", query: "nothing", results: { hasMore: false, limit: 20, offset: 0, results: [], total: 0 } },
    { label: "failure", error: "boom", query: "晶体", results: TWO_HITS },
    { label: "untouched field", query: "" },
  ]) {
    const stage = await mount(state as never);
    try {
      const field = stage.view.root.findByProps({ className: "search-panel-input" }).props;
      assert.equal(field["aria-expanded"], false, `${state.label}: nothing is expanded`);
      assert.equal(field["aria-controls"], undefined, `${state.label}: nothing to control`);
      assert.equal(field["aria-activedescendant"], undefined, `${state.label}: nothing to point at`);
      assert.equal(
        stage.view.root.findAll((node) => node.props["role"] === "listbox").length,
        0,
        `${state.label}: no listbox is drawn`,
      );
    } finally {
      await act(async () => stage.view.unmount());
    }
  }
});

test("an error with retained results removes the list and the active descendant", async () => {
  const stage = await mount({ error: "boom", query: "晶体", results: TWO_HITS });
  try {
    const field = () => stage.view.root.findByProps({ className: "search-panel-input" }).props;
    assert.equal(field()["aria-expanded"], false, "the error note replaces the list");
    assert.equal(field()["aria-controls"], undefined);
    assert.equal(
      stage.view.root.findAll((node) => node.props["role"] === "listbox").length,
      0,
      "no listbox is drawn beside the error",
    );
    // The rows are still retained in `results`; walking the keyboard must not
    // point at one of them now that they are not rendered.
    await pressKey(stage.view, "ArrowDown");
    assert.equal(field()["aria-activedescendant"], undefined, "nothing is named while the note is shown");
    assert.equal(
      stage.view.root.findAll((node) => node.props["className"] === "search-hit").length,
      0,
      "and no row is drawn",
    );
  } finally {
    await act(async () => stage.view.unmount());
  }
});
