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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ComposerReference } from "../src/api/types.js";
import { formatFileSize } from "../src/app/attachments.js";
import {
  LOCAL_CONTEXT_REFERENCE_LIMIT,
  localContextBridge,
  localContextPlatform,
  mergeLocalReferences,
  revealLocalContext,
  toLocalPathReference,
  type LocalContextBridge,
} from "../src/app/local-context.js";
import { TEXT } from "../src/text.js";
import { AddContextMenu, ContextReferenceTray } from "../src/views/Composer.js";
import { UserRow } from "../src/views/Conversation.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const host = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean; window?: unknown };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function withWindow<T>(value: unknown, body: () => Promise<T> | T): Promise<T> {
  const previous = host.window;
  host.window = value;
  try {
    return await body();
  } finally {
    host.window = previous;
  }
}

function buttonWithText(view: ReactTestRenderer, text: string) {
  return view.root.findAll((node) => node.type === "button"
    && node.findAll((child) => typeof child.props.children === "string" && child.props.children.includes(text)).length > 0)[0];
}

const baseBridge: LocalContextBridge = {
  listFolder: async () => ({ entries: [], name: "folder", ok: true, path: "/tmp/folder" }),
  pickFiles: async () => ({ canceled: true, files: [] }),
  pickFolder: async () => ({ canceled: true }),
  reveal: async () => ({ ok: true }),
};

test("the local-context bridge is offered only when every narrowed operation exists", async () => {
  await withWindow(undefined, () => {
    assert.equal(localContextBridge(), undefined);
    assert.equal(localContextPlatform(), undefined);
  });
  await withWindow({ sdShell: {} }, () => {
    assert.equal(localContextBridge(), undefined);
  });
  await withWindow({ sdShell: { localContext: { pickFiles: baseBridge.pickFiles } } }, () => {
    assert.equal(localContextBridge(), undefined, "a partial bridge is not a usable shell");
  });
  await withWindow({ sdShell: { localContext: baseBridge, platform: "darwin" } }, () => {
    assert.equal(localContextBridge(), baseBridge);
    assert.equal(localContextPlatform(), "darwin");
  });
  await withWindow({ sdShell: { localContext: baseBridge, platform: "win32" } }, () => {
    assert.equal(localContextPlatform(), "win32");
  });
});

test("a selected path becomes a local_path reference for files and directories", () => {
  assert.deepEqual(toLocalPathReference({ kind: "file", name: "data.csv", path: "/tmp/data.csv" }), {
    id: "/tmp/data.csv",
    kind: "local_path",
    label: "data.csv",
    path: "/tmp/data.csv",
    pathKind: "file",
  });
  assert.deepEqual(toLocalPathReference({ kind: "directory", name: "", path: "/tmp/project" }), {
    id: "/tmp/project",
    kind: "local_path",
    label: "project",
    path: "/tmp/project",
    pathKind: "directory",
  });
  assert.equal(toLocalPathReference({ kind: "file", name: "x", path: "" }), undefined);
  assert.equal(toLocalPathReference({ kind: "file", name: "x", path: "/tmp/a\0b" }), undefined);
});

test("merging local references keeps order, dedupes by path and enforces the 16-reference cap", () => {
  const ref = (path: string, label = ""): ComposerReference => ({
    id: path,
    kind: "local_path",
    label: label || path.split("/").at(-1) || path,
    path,
    pathKind: "file",
  });
  const existing = [ref("/tmp/a.txt", "a.txt")];
  const merged = mergeLocalReferences(existing, [
    ref("/tmp/a.txt", "duplicate"),
    { id: "artifact-1", kind: "artifact", label: "artifact" },
    ref("/tmp/b.txt", "b.txt"),
  ]);
  assert.deepEqual(merged, {
    overflow: 0,
    references: [existing[0], ref("/tmp/b.txt", "b.txt")],
  });
  assert.deepEqual(mergeLocalReferences([], [ref("/tmp/a.txt", "   ")]).references[0]?.label, "a.txt",
    "an empty label never produces an empty chip");

  const many = Array.from({ length: LOCAL_CONTEXT_REFERENCE_LIMIT + 2 }, (_, index) => ref(`/tmp/f-${index}.txt`));
  const capped = mergeLocalReferences([], many);
  assert.equal(LOCAL_CONTEXT_REFERENCE_LIMIT, 16);
  assert.equal(capped.references.length, 16);
  assert.equal(capped.overflow, 2);
  assert.equal(capped.references[0]?.path, "/tmp/f-0.txt");
  assert.equal(capped.references.at(-1)?.path, "/tmp/f-15.txt");
});

test("revealing a reference reports a missing or unauthorized path instead of failing silently", async () => {
  const notices: Array<{ message: string; tone?: string }> = [];
  const notify = (message: string, tone?: "error" | "info") => notices.push({ message, tone });
  const reference = { id: "/tmp/data.csv", label: "data.csv", path: "/tmp/data.csv" };

  assert.equal(await revealLocalContext(undefined, reference, notify), false);
  assert.deepEqual(notices.at(-1), { message: TEXT.localContext.noShell, tone: "error" });

  const ok = await revealLocalContext({ ...baseBridge, reveal: async () => ({ ok: true }) }, reference, notify);
  assert.equal(ok, true);
  assert.equal(notices.length, 1, "a successful reveal adds no notice");

  await revealLocalContext({ ...baseBridge, reveal: async () => ({ missing: true, ok: false, reason: "missing" }) }, reference, notify);
  assert.deepEqual(notices.at(-1), { message: TEXT.localContext.missing("data.csv"), tone: "error" });

  await revealLocalContext({ ...baseBridge, reveal: async () => ({ ok: false, reason: "not-authorized" }) }, reference, notify);
  assert.equal(notices.at(-1)?.message, TEXT.localContext.notAuthorized);

  await revealLocalContext({ ...baseBridge, reveal: async () => { throw new Error("ipc gone"); } }, reference, notify);
  assert.equal(notices.at(-1)?.message, TEXT.localContext.unopenable);
});

test("the add-context menu without a shell disables its choices and says why", async () => {
  await withWindow(undefined, () => {
    const markup = renderToStaticMarkup(React.createElement(AddContextMenu, { onClose: () => {} }));
    assert.match(markup, new RegExp(TEXT.localContext.addContext));
    assert.match(markup, new RegExp(TEXT.localContext.files));
    assert.match(markup, new RegExp(TEXT.localContext.folder));
    assert.equal([...markup.matchAll(/<button[^>]*disabled=""/gu)].length, 2);
    assert.match(markup, new RegExp(TEXT.localContext.noShell));
    assert.match(markup, new RegExp(TEXT.localContext.readOnlyNote));
    assert.ok(TEXT.localContext.readOnlyNote.includes("#1767"), "the UI says mount enforcement is pending #1767");
    assert.doesNotMatch(TEXT.localContext.readOnlyNote, /由执行沙箱约束|enforces read-only/u,
      "the UI does not claim sandbox-enforced read-only while #1767 is unmerged");
  });
});

test("the add-context menu states Windows cannot enforce read-only", async () => {
  const win = renderToStaticMarkup(React.createElement(AddContextMenu, { onClose: () => {} }));
  assert.doesNotMatch(win, new RegExp(TEXT.localContext.windowsReadOnly));
  await withWindow({ sdShell: { localContext: baseBridge, platform: "win32" } }, () => {
    const markup = renderToStaticMarkup(React.createElement(AddContextMenu, { onClose: () => {} }));
    assert.match(markup, new RegExp(TEXT.localContext.windowsReadOnly));
  });
  await withWindow({ sdShell: { localContext: baseBridge, platform: "darwin" } }, () => {
    const markup = renderToStaticMarkup(React.createElement(AddContextMenu, { onClose: () => {} }));
    assert.doesNotMatch(markup, new RegExp(TEXT.localContext.windowsReadOnly));
  });
});

test("choosing Files adds local_path references and cancel adds none", async () => {
  host.IS_REACT_ACT_ENVIRONMENT = true;
  const added: ComposerReference[][] = [];
  const closed: number[] = [];
  const files = [
    { kind: "file" as const, name: "a.csv", path: "/tmp/a.csv", size: 12 },
    { kind: "file" as const, name: "b.txt", path: "/tmp/b.txt", size: 34 },
  ];
  const bridge: LocalContextBridge = {
    ...baseBridge,
    pickFiles: async () => ({ canceled: false, files }),
  };
  let view: ReactTestRenderer | undefined;
  await withWindow({ sdShell: { localContext: bridge } }, async () => {
    await act(async () => {
      view = create(React.createElement(AddContextMenu, {
        onAdd: (references) => added.push(references),
        onClose: () => closed.push(1),
      }));
    });
    const filesButton = buttonWithText(view!, TEXT.localContext.files);
    assert.ok(filesButton);
    await act(async () => {
      filesButton!.props.onClick();
      await tick();
    });
  });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(added, [[
    { id: "/tmp/a.csv", kind: "local_path", label: "a.csv", path: "/tmp/a.csv", pathKind: "file" },
    { id: "/tmp/b.txt", kind: "local_path", label: "b.txt", path: "/tmp/b.txt", pathKind: "file" },
  ]]);
  assert.deepEqual(closed, [1]);

  added.length = 0;
  closed.length = 0;
  await withWindow({ sdShell: { localContext: baseBridge } }, async () => {
    await act(async () => {
      view = create(React.createElement(AddContextMenu, {
        onAdd: (references) => added.push(references),
        onClose: () => closed.push(1),
      }));
    });
    const filesButton = buttonWithText(view!, TEXT.localContext.files);
    await act(async () => {
      filesButton!.props.onClick();
      await tick();
    });
  });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(added, [], "a cancelled picker produces no empty chip");
  assert.deepEqual(closed, [], "cancelling the picker leaves the menu open for another choice");
});

test("choosing a Folder lists its files with sizes, ticks them by default, and adds only ticked entries", async () => {
  host.IS_REACT_ACT_ENVIRONMENT = true;
  const added: ComposerReference[][] = [];
  const bridge: LocalContextBridge = {
    ...baseBridge,
    listFolder: async () => ({
      entries: [
        { kind: "file", name: "a.csv", path: "/tmp/folder/a.csv", size: 2048 },
        { kind: "file", name: "b.txt", path: "/tmp/folder/b.txt", size: 34 },
      ],
      name: "folder",
      ok: true,
      path: "/tmp/folder",
    }),
    pickFolder: async () => ({ canceled: false, folder: { name: "folder", path: "/tmp/folder" } }),
  };
  let view: ReactTestRenderer | undefined;
  await withWindow({ sdShell: { localContext: bridge } }, async () => {
    await act(async () => {
      view = create(React.createElement(AddContextMenu, {
        onAdd: (references) => added.push(references),
        onClose: () => {},
      }));
    });
    const folderButton = buttonWithText(view!, TEXT.localContext.folder);
    assert.ok(folderButton);
    await act(async () => {
      folderButton!.props.onClick();
      await tick();
    });
    const painted = JSON.stringify(view!.toJSON());
    assert.match(painted, /a\.csv/);
    assert.match(painted, /b\.txt/);
    assert.ok(painted.includes(formatFileSize(2048)));
    assert.ok(painted.includes(formatFileSize(34)));
    assert.match(painted, new RegExp(TEXT.localContext.wholeFolder));

    const checks = view!.root.findAllByType("input");
    assert.equal(checks.length, 3, "whole-folder row plus two listed files");
    assert.equal(checks[0]!.props.checked, false);
    assert.equal(checks[1]!.props.checked, true);
    assert.equal(checks[2]!.props.checked, true);

    // Untick a.csv: only b.txt is still ticked for confirmation.
    await act(async () => { checks[1]!.props.onChange(); });
    const confirm = buttonWithText(view!, TEXT.localContext.confirm(1));
    assert.ok(confirm);
    await act(async () => { confirm!.props.onClick(); });
  });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(added, [[
    { id: "/tmp/folder/b.txt", kind: "local_path", label: "b.txt", path: "/tmp/folder/b.txt", pathKind: "file" },
  ]]);
});

test("a folder confirmation can tick the whole folder and is disabled with nothing ticked", async () => {
  host.IS_REACT_ACT_ENVIRONMENT = true;
  const added: ComposerReference[][] = [];
  const bridge: LocalContextBridge = {
    ...baseBridge,
    listFolder: async () => ({ entries: [], name: "empty", ok: true, path: "/tmp/empty" }),
    pickFolder: async () => ({ canceled: false, folder: { name: "empty", path: "/tmp/empty" } }),
  };
  let view: ReactTestRenderer | undefined;
  await withWindow({ sdShell: { localContext: bridge } }, async () => {
    await act(async () => {
      view = create(React.createElement(AddContextMenu, {
        onAdd: (references) => added.push(references),
        onClose: () => {},
      }));
    });
    await act(async () => {
      buttonWithText(view!, TEXT.localContext.folder)!.props.onClick();
      await tick();
    });
    assert.match(JSON.stringify(view!.toJSON()), new RegExp(TEXT.localContext.folderEmpty));
    const confirm = () => buttonWithText(view!, TEXT.localContext.addContext);
    assert.ok(confirm());
    assert.equal(confirm()!.props.disabled, true, "nothing ticked leaves confirm disabled");
    const folderRow = view!.root.findAllByType("input")[0]!;
    await act(async () => { folderRow.props.onChange(); });
    assert.equal(confirm()!.props.disabled, false);
    await act(async () => { confirm()!.props.onClick(); });
  });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(added, [[
    { id: "/tmp/empty", kind: "local_path", label: "empty", path: "/tmp/empty", pathKind: "directory" },
  ]]);
});

test("the context tray renders a chip per reference and calls open/remove per chip", async () => {
  host.IS_REACT_ACT_ENVIRONMENT = true;
  const references: ComposerReference[] = [
    { id: "/tmp/a.csv", kind: "local_path", label: "a.csv", path: "/tmp/a.csv", pathKind: "file" },
    { id: "/tmp/folder", kind: "local_path", label: "folder", path: "/tmp/folder", pathKind: "directory" },
  ];
  assert.equal(renderToStaticMarkup(React.createElement(ContextReferenceTray, { references: [] })), "");
  const opened: ComposerReference[] = [];
  const removed: string[] = [];
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(React.createElement(ContextReferenceTray, {
      onOpen: (reference) => opened.push(reference),
      onRemove: (id) => removed.push(id),
      references,
    }));
  });
  const painted = JSON.stringify(view!.toJSON());
  assert.match(painted, /a\.csv/);
  assert.match(painted, new RegExp(TEXT.localContext.kindFolder));
  const open = view!.root.findAllByType("button")
    .find((node) => JSON.stringify(node.props["aria-label"]).includes("a.csv"));
  const remove = view!.root.findAllByType("button")
    .find((node) => node.props["aria-label"] === TEXT.localContext.remove("folder"));
  assert.ok(open && remove);
  await act(async () => { open!.props.onClick(); remove!.props.onClick(); });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(opened, [references[0]]);
  assert.deepEqual(removed, ["/tmp/folder"]);
});

test("a sent user turn keeps its persisted local_path chips and reveals them without remove controls", async () => {
  host.IS_REACT_ACT_ENVIRONMENT = true;
  const references: ComposerReference[] = [
    { id: "/tmp/a.csv", kind: "local_path", label: "a.csv", path: "/tmp/a.csv", pathKind: "file" },
    { id: "/tmp/folder", kind: "local_path", label: "folder", path: "/tmp/folder", pathKind: "directory" },
  ];
  const opened: ComposerReference[] = [];
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(React.createElement(UserRow, {
      content: "Inspect these.",
      onReferenceClick: (reference) => opened.push(reference),
      references,
    }));
  });
  const painted = JSON.stringify(view!.toJSON());
  assert.match(painted, /a\.csv/);
  assert.match(painted, /folder/);
  assert.match(painted, new RegExp(TEXT.localContext.openInFileManager("a.csv")));
  assert.equal(view!.root.findAllByType("button")
    .some((node) => typeof node.props["aria-label"] === "string" && node.props["aria-label"].startsWith("移除 ")), false,
  "a sent turn keeps its chips but has no composer remove control");
  const open = view!.root.findAllByType("button")
    .find((node) => node.props["aria-label"] === TEXT.localContext.openInFileManager("folder"));
  assert.ok(open);
  await act(async () => { open!.props.onClick(); });
  await act(async () => { view?.unmount(); });
  assert.deepEqual(opened, [references[1]]);

  const nonLocal = renderToStaticMarkup(React.createElement(UserRow, {
    content: "No local refs.",
    references: [
      { id: "artifact-1", kind: "artifact", label: "artifact1" },
      { id: "", kind: "local_path", label: "empty", path: "" },
    ],
  }));
  assert.doesNotMatch(nonLocal, /context-tray|context-chip/u, "non-local and malformed references leave no empty chip");
  assert.doesNotMatch(nonLocal, /a\.csv/u);
});
