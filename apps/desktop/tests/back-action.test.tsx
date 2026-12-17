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

// #1649: one back affordance, so the gesture stops moving between the top-left
// corner and the bottom-right of the window. The label belongs to the page (each
// one names where it goes back to), and the footer decides the position — this
// pins the button's own contract: it is a button, it says the caller's label,
// and it cannot fire while the page is busy.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import React from "react";

import { BackAction } from "../src/views/BackAction.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

function markup(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

describe("the shared back action", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("reads the caller's label, and does not invent one", async () => {
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<BackAction label="返回技能列表" onClick={() => undefined} />); });
    try {
      assert.match(markup(view), /返回技能列表/u);
      assert.match(markup(view), /"className":"back-action"/u);
      assert.match(markup(view), /"type":"button"/u);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("calls back once per press", async () => {
    let presses = 0;
    let view!: ReactTestRenderer;
    await act(async () => { view = create(<BackAction label="返回" onClick={() => { presses += 1; }} />); });
    try {
      const button = view.root.findAll((node) => node.type === "button")[0]!;
      await act(async () => { button.props.onClick(); });
      assert.equal(presses, 1);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("cannot fire while the page is busy, and says so in the markup", async () => {
    let presses = 0;
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<BackAction disabled label="返回" onClick={() => { presses += 1; }} />);
    });
    try {
      const button = view.root.findAll((node) => node.type === "button")[0]!;
      // The attribute is the contract: the browser is what refuses the press on
      // a disabled button, and this renderer calls the prop directly, so firing
      // it here would only prove that the handler exists.
      assert.equal(button.props.disabled, true, "a busy page still offers a live back button");
      assert.match(markup(view), /"disabled":true/u);
      assert.equal(presses, 0);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("leaves its place in the action row to the row's own alignment", () => {
    // #1667 review F1: a main-axis auto margin absorbs all the free space, so
    // the footer's `justify-content: flex-end` stops applying and the button
    // lands at the far left of the window. A rendered position is a browser
    // fact (the frame set is the proof of it); what a node test can hold is
    // that the rule does not place itself.
    const sheet = readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");
    const rule = sheet.match(/\.back-action \{([^}]*)\}/u)?.[1] ?? "";
    assert.ok(rule !== "", "the back action has no rule in the settings sheet");
    assert.doesNotMatch(
      rule,
      /margin(-inline)?(-(left|right|start|end))?\s*:\s*auto/u,
      "the button places itself instead of the action row",
    );
    assert.match(rule, /color:\s*var\(--text-hint\)/u, "the label sits under the sheet's own contrast tokens");
  });
});
