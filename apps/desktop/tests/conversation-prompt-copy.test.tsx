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
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";

import { setLanguage, TEXT } from "../src/text.js";
import { appendEvolveDirection } from "@sciencediscovery/schema";
import { evolveCommand } from "../src/evolve/command.js";
import { UserRow } from "../src/views/Conversation.js";
import type { UploadedFile } from "../src/views/uploads.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the app reaches for when the reader presses a copy control: the
 *  clipboard boundary and the timer the feedback resets on. Both are globals
 *  in Node only for the duration of this file. */
const copies: string[] = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  writable: true,
  value: { clipboard: { writeText: async (text: string) => { copies.push(text); } } },
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  writable: true,
  value: {
    setTimeout: (handler: () => void, timeout?: number) => setTimeout(handler, timeout),
    clearTimeout: (handle?: number) => clearTimeout(handle),
  },
});

// The language store is module state; leave it at the default for the other
// cases the runner may load after this file.
afterEach(() => setLanguage("zh-CN"));

async function mount(content: string, files?: readonly UploadedFile[]): Promise<ReactTestRenderer> {
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<UserRow content={content} files={files} />); });
  return view;
}

function buttonOf(view: ReactTestRenderer) {
  const button = view.root.findAllByType("button")
    .find((node) => node.props["aria-label"] === TEXT.conversation.copyPrompt);
  assert.ok(button, "the prompt row must expose its copy action");
  return button;
}

test("the prompt copy action writes the stored prompt once and resets its feedback", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  copies.length = 0;
  setLanguage("zh-CN");
  const prompt = "请分析这个晶体结构\n\n```python\nprint('晶格常数')\n```\n第二行";
  const view = await mount(prompt);
  try {
    assert.equal(buttonOf(view).props.title, TEXT.conversation.copyPrompt);
    await act(async () => {
      buttonOf(view).props.onClick();
      await Promise.resolve();
    });
    assert.deepEqual(copies, [prompt], "the prompt is copied verbatim, once");
    assert.equal(buttonOf(view).props.title, TEXT.conversation.copied);
    assert.deepEqual(buttonOf(view).children, ["✓"]);
    await act(async () => context.mock.timers.tick(1_599));
    assert.equal(buttonOf(view).props.title, TEXT.conversation.copied, "the feedback is still up before the interval");
    await act(async () => context.mock.timers.tick(1));
    assert.equal(buttonOf(view).props.title, TEXT.conversation.copyPrompt, "it resets after 1600 ms like the answer copy");
    assert.notDeepEqual(buttonOf(view).children, ["✓"]);
  } finally {
    await act(async () => view.unmount());
  }
});

test("the prompt copy action is named in the active language", async () => {
  for (const [language, label] of [["zh-CN", "复制提问"], ["en", "Copy prompt"]] as const) {
    setLanguage(language);
    const view = await mount("QUESTION");
    try {
      assert.equal(buttonOf(view).props["aria-label"], label);
      assert.equal(buttonOf(view).props.title, label);
      assert.equal(buttonOf(view).props.type, "button");
    } finally {
      await act(async () => view.unmount());
    }
  }
});

test("an attachment-bearing prompt copies only its text", async () => {
  copies.length = 0;
  setLanguage("zh-CN");
  const prompt = "比较这两个文件\n\n```\nA\n```";
  const files: UploadedFile[] = [
    { kind: "data", name: "structure.cif", path: "/workspace/structure.cif" },
    { kind: "pdf", name: "paper.pdf", path: "/workspace/paper.pdf" },
  ];
  const view = await mount(prompt, files);
  try {
    const markup = JSON.stringify(view.toJSON());
    assert.match(markup, /structure\.cif/);
    assert.match(markup, /paper\.pdf/);
    await act(async () => {
      buttonOf(view).props.onClick();
      await Promise.resolve();
    });
    assert.deepEqual(copies, [prompt], "attachments are separate objects and never enter the clipboard payload");
  } finally {
    await act(async () => view.unmount());
  }
});

test("an evolve turn copies what the row shows, not the flags it hid", async () => {
  copies.length = 0;
  setLanguage("zh-CN");
  const direction = { baseline: JSON.stringify({ window: 8, capacity: 32 }), editable: ["window"] };
  const sent = appendEvolveDirection(evolveCommand("puct", "提升薄膜通量并保持选择性", "auto", true), direction);
  // The stored message is untouched: every flag and the direction block stay in it.
  assert.match(sent, /--allow-direct/u);
  assert.match(sent, /evolve-input/u);
  const view = await mount(sent);
  try {
    await act(async () => {
      buttonOf(view).props.onClick();
      await Promise.resolve();
    });
    assert.deepEqual(
      copies,
      ["/evolve-design --algorithm puct --no-confirm 提升薄膜通量并保持选择性"],
      "the clipboard gets the displayed command: no --allow-direct and no direction block",
    );
  } finally {
    await act(async () => view.unmount());
  }
});
