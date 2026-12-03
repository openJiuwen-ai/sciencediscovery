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
import assert from "node:assert/strict";
import React, { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  DEFAULT_READER_FONT,
  READER_FONT_SIZES,
  blocksReaderEntry,
  createReaderFontStore,
  enterReaderSurface,
  isReaderFont,
  isReaderShortcut,
  leaveReaderSurface,
  ownsReaderShortcut,
  readReaderFont,
  readerFontStyle,
  readerScalesText,
  writeReaderFont,
  type ReaderFont,
} from "../src/app/document-reader.js";
import { READER_FONT_STORAGE_KEY, type ReadableStorage } from "../src/state/storage.js";
import { setLanguage } from "../src/text.js";
import { ReaderToolbar } from "../src/views/DocumentReader.js";

const { afterEach, describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

/** A storage that keeps what it is given, like `localStorage` without a browser. */
function memoryStorage(initial: Record<string, string> = {}): ReadableStorage & { values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => values[key] ?? null,
    removeItem: (key) => {
      delete values[key];
    },
    setItem: (key, value) => {
      values[key] = value;
    },
  };
}

function key(over: Partial<Parameters<typeof isReaderShortcut>[0]> = {}): Parameters<typeof isReaderShortcut>[0] {
  return { altKey: false, ctrlKey: false, key: "f", metaKey: false, shiftKey: false, ...over };
}

afterEach(() => setLanguage("zh-CN"));

describe("the reading type size", () => {
  it("is the size the page already used until the reader picks another", () => {
    assert.equal(DEFAULT_READER_FONT, 15);
    assert.deepEqual([...READER_FONT_SIZES], [15, 17, 20]);
    assert.equal(readReaderFont(memoryStorage()), 15);
  });

  it("remembers the picked size, and reads it back after a restart", () => {
    const storage = memoryStorage();
    writeReaderFont(storage, 20);
    // The key the rest of the app's preferences use, under the desktop namespace.
    assert.equal(storage.values[READER_FONT_STORAGE_KEY], "20");
    assert.equal(readReaderFont(storage), 20);
  });

  it("falls back to the default for a value the page cannot draw", () => {
    // A hand-edited store, or a key an older build left behind: the page must
    // still read, at the size it always read at.
    assert.equal(readReaderFont(memoryStorage({ [READER_FONT_STORAGE_KEY]: "31" })), 15);
    assert.equal(readReaderFont(memoryStorage({ [READER_FONT_STORAGE_KEY]: "large" })), 15);
    assert.equal(isReaderFont(17), true);
    assert.equal(isReaderFont("17"), false);
    assert.equal(isReaderFont(undefined), false);
  });

  it("hands the size to the stylesheet as one custom property", () => {
    assert.deepEqual(readerFontStyle(20), { "--doc-font-size": "20px" });
  });
});

describe("the size every surface reads", () => {
  it("gives both readers the value one of them picked", () => {
    // The panel's reader is mounted for the whole session and the dialog's is
    // mounted when a citation opens. The size lives in the store they share,
    // so the pick reaches the surface that did not make it (review round 4).
    const storage = memoryStorage();
    const store = createReaderFontStore(storage);
    assert.equal(store.get(), DEFAULT_READER_FONT);

    const seen: ReaderFont[] = [];
    const unsubscribe = store.subscribe(() => seen.push(store.get()));
    store.set(20);
    assert.equal(store.get(), 20);
    assert.deepEqual(seen, [20]);
    // The preference still outlives the session, so a restart opens at 20.
    assert.equal(readReaderFont(storage), 20);

    // A surface that has gone away must not be woken up.
    unsubscribe();
    store.set(17);
    assert.deepEqual(seen, [20]);
    assert.equal(readReaderFont(storage), 17);
  });

  it("starts from the stored size, and keeps one when there is no storage", () => {
    const stored = createReaderFontStore(memoryStorage({ [READER_FONT_STORAGE_KEY]: "17" }));
    assert.equal(stored.get(), 17);
    assert.equal(createReaderFontStore(undefined).get(), DEFAULT_READER_FONT);
    // Nothing to persist, so the pick applies to the surface and is kept here.
    const memory = createReaderFontStore(undefined);
    memory.set(20);
    assert.equal(memory.get(), 20);
  });
});

describe("when a reading layer would be invisible", () => {
  it("refuses the entry only for something above the surface's own layers", () => {
    const host = Symbol("host-dialog");
    const card = Symbol("card");
    const reader = Symbol("reader");
    // Nothing is open, or the surface's own dialog is in front: the layer goes
    // on top of it and the Escape order is what it should be.
    assert.equal(blocksReaderEntry(null, null, null), false);
    assert.equal(blocksReaderEntry(host, host, null), false);
    // A dialog opened over the surface paints at 1300, so a new 380 layer would
    // be invisible while its Escape token sat above the dialog's.
    assert.equal(blocksReaderEntry(card, host, null), true);
    assert.equal(blocksReaderEntry(card, null, null), true);
    // The surface's own layer is not "above" the surface it fills.
    assert.equal(blocksReaderEntry(reader, null, reader), false);
  });
});

describe("the key that opens the reading mode", () => {
  it("is Ctrl/Cmd+Shift+F in either modifier", () => {
    assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true })), true);
    assert.equal(isReaderShortcut(key({ metaKey: true, shiftKey: true })), true);
    assert.equal(isReaderShortcut(key({ ctrlKey: true, key: "F", shiftKey: true })), true);
  });

  it("is nothing on its own: a bare F belongs to whatever has the caret", () => {
    assert.equal(isReaderShortcut(key()), false);
    assert.equal(isReaderShortcut(key({ shiftKey: true })), false);
    assert.equal(isReaderShortcut(key({ ctrlKey: true })), false);
  });

  it("leaves the other combinations alone", () => {
    assert.equal(isReaderShortcut(key({ altKey: true, ctrlKey: true, shiftKey: true })), false);
    assert.equal(isReaderShortcut(key({ ctrlKey: true, shiftKey: true, key: "d" })), false);
  });
});

describe("which surface answers the shortcut", () => {
  it("gives the key to the surface opened last, so one press opens one overlay", () => {
    const panel = enterReaderSurface();
    assert.equal(ownsReaderShortcut(panel), true);

    // The artifact dialog opens over the panel: the dialog is the document in
    // front, and the panel behind it must not also fill the window.
    const dialog = enterReaderSurface();
    assert.equal(ownsReaderShortcut(panel), false);
    assert.equal(ownsReaderShortcut(dialog), true);

    leaveReaderSurface(dialog);
    assert.equal(ownsReaderShortcut(panel), true);

    leaveReaderSurface(panel);
    assert.equal(ownsReaderShortcut(panel), false);
  });

  it("forgets a surface that unmounts out of order", () => {
    const panel = enterReaderSurface();
    const dialog = enterReaderSurface();
    leaveReaderSurface(panel);
    assert.equal(ownsReaderShortcut(dialog), true);
    // Leaving twice is harmless: a cleanup can run after the token is gone.
    leaveReaderSurface(panel);
    leaveReaderSurface(dialog);
    assert.equal(ownsReaderShortcut(dialog), false);
  });
});

describe("which documents the size applies to", () => {
  it("sets Markdown and plain text, the two documents read as prose", () => {
    assert.equal(readerScalesText({ content: "# 报告\n", label: "report.md", path: "report.md" }), true);
    assert.equal(readerScalesText({ content: "一段正文。", label: "notes.txt", path: "notes.txt" }), true);
    assert.equal(readerScalesText({ content: "正文", label: "notes.txt", mediaType: "text/plain", path: "" }), true);
  });

  it("leaves the kinds that are set in their own columns alone", () => {
    // A table's type is its columns', a listing's is the file's own: offering
    // a size that changes nothing would be a control that does not work.
    assert.equal(readerScalesText({ content: "a,b\n1,2\n", label: "rows.csv", path: "rows.csv" }), false);
    assert.equal(readerScalesText({ content: "import math\n", label: "plot.py", path: "plot.py" }), false);
    assert.equal(readerScalesText({ content: "{}", label: "bundle.json", path: "bundle.json" }), false);
    assert.equal(readerScalesText({ content: "log line", label: "run.log", path: "run.log" }), false);
    assert.equal(readerScalesText({ label: "paper.pdf", path: "paper.pdf" }), false);
    assert.equal(readerScalesText({ label: "figure.png", path: "figure.png" }), false);
    // A structure is claimed by the 3D viewer before the text kinds are asked.
    assert.equal(readerScalesText({ content: "ATOM      1  CA  ALA A   1\n", label: "crystal.pdb", path: "crystal.pdb" }), false);
  });
});

describe("the reading bar", () => {
  it("offers the three sizes, marks the current one, and leaves by the structure viewer's wording", () => {
    const markup = renderToStaticMarkup(
      <ReaderToolbar
        exitButtonRef={createRef<HTMLButtonElement>()}
        font={17}
        name="report.md"
        onExit={() => {}}
        onFont={() => {}}
        scales
        toolbarRef={createRef<HTMLDivElement>()}
      />,
    );

    assert.match(markup, /class="reader-toolbar"/u);
    assert.match(markup, /report\.md/u);
    // One button per size, named by the size it sets.
    assert.equal(markup.match(/<button[^>]*class="reader-font[^"]*"/gu)?.length, 3);
    assert.match(markup, /aria-label="字号 15 像素"/u);
    assert.match(markup, /aria-label="字号 17 像素" aria-pressed="true"/u);
    assert.match(markup, /aria-label="字号 20 像素"/u);
    // The way out is the phrase the structure viewer already uses.
    assert.match(markup, /退出全屏/u);
  });

  it("leaves the size group out for a document it cannot scale", () => {
    const markup = renderToStaticMarkup(
      <ReaderToolbar
        exitButtonRef={createRef<HTMLButtonElement>()}
        font={15}
        name="plot.py"
        onExit={() => {}}
        onFont={() => {}}
        scales={false}
        toolbarRef={createRef<HTMLDivElement>()}
      />,
    );

    assert.match(markup, /class="reader-toolbar"/u);
    // The way out is still there; only the choice that would do nothing is not.
    assert.match(markup, /退出全屏/u);
    assert.doesNotMatch(markup, /class="reader-fonts"/u);
    assert.doesNotMatch(markup, /字号/u);
  });

  it("speaks English when the interface does", () => {
    setLanguage("en");
    const markup = renderToStaticMarkup(
      <ReaderToolbar
        exitButtonRef={createRef<HTMLButtonElement>()}
        font={15}
        name="report.md"
        onExit={() => {}}
        onFont={() => {}}
        scales
        toolbarRef={createRef<HTMLDivElement>()}
      />,
    );
    assert.match(markup, /aria-label="Text size 20 pixels"/u);
    assert.match(markup, /Exit full screen/u);
  });
});
