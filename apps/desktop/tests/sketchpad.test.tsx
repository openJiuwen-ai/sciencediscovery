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
// Classic JSX runtime under tsx, so React has to be in scope here.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { InkReading, InkStatus, InkStroke, ModelProfile } from "@sciencediscovery/schema";

import { defaultVisionModelId, visionModels } from "../src/api/ink.js";
import { getLanguage, TEXT } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { SketchPad, type SketchPadProps } from "../src/views/SketchPad.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const VISION = { id: "v1", name: "Vision model", vision: true } as ModelProfile;
const TEXT_ONLY = { id: "t1", name: "Text model", vision: false } as ModelProfile;
const STROKE: InkStroke = { id: "s1", pointerId: 1, pointerType: "pen", points: [[1, 2, 0.5, 0, 0, 0], [8, 3, 0.5, 0, 0, 10]], t0: 1 };
const AVAILABLE: InkStatus = { available: true, profiles: [{ description: "d", id: "mathematics", label: "Mathematics" }] };

/** The two routes the pad calls, answered in memory; every request is kept. */
function client(status: InkStatus, reading?: InkReading | Error) {
  const calls: Array<{ body?: unknown; path: string }> = [];
  return {
    calls,
    client: {
      request: async (path: string, init: RequestInit = {}) => {
        calls.push({ path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (path === "/api/ink") return status;
        if (reading instanceof Error) throw reading;
        return reading;
      },
    } as never,
  };
}

function props(overrides: Partial<SketchPadProps> = {}): SketchPadProps {
  return {
    client: client(AVAILABLE).client,
    models: [TEXT_ONLY, VISION],
    onClose: () => {},
    onInsert: () => {},
    onStrokes: () => {},
    selectedModelId: "t1",
    sessionId: "session-1",
    strokes: [STROKE],
    ...overrides,
  };
}

/** react-test-renderer has no DOM: the pad's key listener needs a document to sit on. */
function withDocument<T>(work: () => Promise<T>): Promise<T> {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = { addEventListener: () => {}, removeEventListener: () => {} };
  return work().finally(() => { globals.document = previous; });
}

const button = (view: ReactTestRenderer, label: string) =>
  view.root.findAll((node) => node.type === "button" && node.children.includes(label))[0];

test("the pad opens on a drawing area with undo, clear and read", () => {
  const markup = renderToStaticMarkup(<SketchPad {...props()} />);
  assert.ok(markup.includes(`aria-label="${TEXT.sketch.canvas}"`));
  assert.ok(markup.includes(`>${TEXT.sketch.undo}</button>`));
  assert.ok(markup.includes(`>${TEXT.sketch.clear}</button>`));
  assert.ok(markup.includes(TEXT.sketch.checking), "until the server answers, the pad says it is checking");
  assert.ok(markup.includes(`<button class="primary-button" disabled="" type="button">${TEXT.sketch.read}</button>`), "nothing is read before the server has said it can");
});

test("only models that read images are offered, the conversation's own first", () => {
  assert.deepEqual(visionModels([TEXT_ONLY, VISION]).map((model) => model.id), ["v1"]);
  assert.equal(defaultVisionModelId([TEXT_ONLY, VISION], "t1"), "v1");
  assert.equal(defaultVisionModelId([VISION, { ...VISION, id: "v2" }], "v2"), "v2");
  assert.equal(defaultVisionModelId([TEXT_ONLY], "t1"), undefined);
});

test("strokes are read, the text can be corrected, and Insert hands over the text and the drawing", async () => {
  const reading: InkReading = {
    durationMs: 40, items: [{ kind: "claim", text: "x > 0" }, { kind: "lemma", text: "y > 0" }], kind: "expression", modelId: "v1", modelName: "Vision model",
    ok: true, png: Buffer.from("png").toString("base64"), profile: "mathematics", text: "$x>0$",
  };
  const fake = client(AVAILABLE, reading);
  const inserted: Array<{ drawing?: File; text: string }> = [];
  await withDocument(async () => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<SketchPad {...props({ client: fake.client, onInsert: (text, drawing) => { inserted.push({ text, ...(drawing ? { drawing } : {}) }); } })} />);
    });
    const read = button(view, TEXT.sketch.read)!;
    assert.equal(read.props.disabled, false);
    await act(async () => { read.props.onClick(); });
    // The interface language goes with every reading: the model describes a drawing in it.
    assert.deepEqual(fake.calls[1], {
      body: { items: false, language: getLanguage(), modelId: "v1", profile: "mathematics", source: { kind: "strokes", strokes: [STROKE] } },
      path: "/api/sessions/session-1/ink/read",
    });
    const field = view.root.findByType("textarea");
    assert.equal(field.props.value, "$x>0$");
    await act(async () => { field.props.onChange({ target: { value: "$x > 0$" } }); });
    assert.ok(view.root.findAll((node) => node.type === "img" && node.props.alt === TEXT.sketch.shown).length === 1);
    const kinds = view.root.findAll((node) => node.type === "span" && node.props.className === "sketch-item-kind").map((node) => node.children.join(""));
    assert.deepEqual(kinds, [TEXT.sketch.itemKinds.claim, "lemma"], "a known kind in the interface's language, another as the library names it");
    await act(async () => { button(view, TEXT.sketch.insert)!.props.onClick(); });
    assert.equal(inserted[0]?.text, "$x > 0$");
    assert.equal(inserted[0]?.drawing?.type, "image/png");
    assert.match(inserted[0]?.drawing?.name ?? "", /^sketch-\d{8}-\d{6}\.png$/);
    await act(async () => { view.unmount(); });
  });
});

test("a refusal from the server is shown in its own words and the drawing stays", async () => {
  const fake = client(AVAILABLE, Object.assign(new Error("Vision model has no saved API key."), { status: 409 }));
  let kept: InkStroke[] | undefined;
  await withDocument(async () => {
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<SketchPad {...props({ client: fake.client, onStrokes: (next) => { kept = next; } })} />); });
    await act(async () => { button(view, TEXT.sketch.read)!.props.onClick(); });
    const alerts = view.root.findAll((node) => node.type === "p" && node.props.role === "alert");
    assert.ok(alerts.some((node) => node.children.includes("Vision model has no saved API key.")));
    assert.ok(view.root.findAll((node) => node.type === "canvas").length === 1, "back on the drawing, which is still there");
    assert.equal(kept, undefined);
    await act(async () => { view.unmount(); });
  });
});

test("without a model that reads images, or without the library, the pad says so and does not read", async () => {
  await withDocument(async () => {
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<SketchPad {...props({ models: [TEXT_ONLY] })} />); });
    assert.ok(view.root.findAll((node) => node.props.role === "alert" && node.children.includes(TEXT.sketch.noVisionModel)).length === 1);
    assert.equal(button(view, TEXT.sketch.read)!.props.disabled, true);
    await act(async () => { view.unmount(); });

    const why = "Handwriting reading is not installed in this build.";
    await act(async () => { view = create(<SketchPad {...props({ client: client({ available: false, profiles: [], why }).client })} />); });
    assert.ok(view.root.findAll((node) => node.props.role === "alert" && node.children.includes(why)).length === 1);
    assert.equal(button(view, TEXT.sketch.read)!.props.disabled, true);
    await act(async () => { view.unmount(); });
  });
});

test("an attached image is read at once, by its place in the files, and inserted without a second copy", async () => {
  const reading: InkReading = { durationMs: 1, kind: "diagram", modelId: "v1", modelName: "Vision model", ok: true, profile: "mathematics", description: "A right triangle." };
  const fake = client(AVAILABLE, reading);
  const inserted: Array<{ drawing?: File; text: string }> = [];
  await withDocument(async () => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<SketchPad {...props({ client: fake.client, image: { name: "board.png", path: "uploads/board.png" }, onInsert: (text, drawing) => { inserted.push({ text, ...(drawing ? { drawing } : {}) }); }, strokes: [] })} />);
    });
    assert.deepEqual((fake.calls[1]?.body as { source: unknown }).source, { kind: "workspace-file", path: "uploads/board.png" });
    assert.equal(view.root.findAll((node) => node.type === "canvas").length, 0);
    await act(async () => { button(view, TEXT.sketch.insert)!.props.onClick(); });
    assert.deepEqual(inserted, [{ text: "A right triangle." }]);
    await act(async () => { view.unmount(); });
  });
});

test("every kind of item the mathematics profile lists has a label in English and in Chinese", () => {
  const kinds = ["assumption", "claim", "definition", "diagram", "example", "note", "other", "question"];
  for (const text of [EN, ZH]) assert.deepEqual(Object.keys(text.sketch.itemKinds).sort(), kinds);
  for (const kind of kinds) assert.notEqual(EN.sketch.itemKinds[kind], ZH.sketch.itemKinds[kind], `${kind} is translated`);
});
