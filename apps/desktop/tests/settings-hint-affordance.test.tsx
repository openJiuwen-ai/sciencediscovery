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

// #1638: a settings row's explanation is not painted on the page any more. It
// opens from the "!" beside the label, on hover and on keyboard focus, and a
// reader who tabs to that mark must get the same sentence a mouse reader gets.
// The rows whose hint *is* the answer (a status sentence, the clause that says
// when a flip takes effect) keep it visible — a tooltip-only state is a state
// nobody reads.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { setLanguage, TEXT } from "../src/text.js";
import { Row } from "../src/views/settings/rows.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const HINT = "只对当前会话生效，不影响全局默认。";

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let view!: ReactTestRenderer;
  await act(async () => { view = create(node); });
  return view;
}

function markup(view: ReactTestRenderer): string {
  return JSON.stringify(view.toJSON());
}

function mark(view: ReactTestRenderer): ReactTestInstance {
  const found = view.root.findAll(
    (node) => node.type === "button" && String(node.props.className ?? "").includes("row-hint-affordance"),
  )[0];
  assert.ok(found, "the row has no explanation affordance");
  return found;
}

function hintWrapper(view: ReactTestRenderer): ReactTestInstance {
  const found = view.root.findAll(
    (node) => node.type === "span" && String(node.props.className ?? "").startsWith("row-hint"),
  )[0];
  assert.ok(found, "the row has no explanation wrapper");
  return found;
}

function tooltip(view: ReactTestRenderer): ReactTestInstance | undefined {
  return view.root.findAll((node) => node.props.role === "tooltip")[0];
}

describe("a settings row's explanation lives behind its mark", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("is not painted on the page before it is asked for", async () => {
    const view = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const painted = markup(view);
      assert.equal(painted.includes(HINT), false, "the explanation is still always-visible text");
      assert.match(painted, /row-hint-affordance/);
      assert.equal(tooltip(view), undefined, "the tooltip is in the tree before anything opened it");
      assert.equal(mark(view).props["aria-expanded"], false);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("opens on keyboard focus, and the mark describes itself with the text", async () => {
    const view = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const button = mark(view);
      await act(async () => { button.props.onFocus(); });
      const shown = tooltip(view);
      assert.ok(shown, "focusing the mark did not open the explanation");
      assert.equal(shown.props.children, HINT);
      // The description is what a screen reader reads after the button's name;
      // `role="tooltip"` alone announces nothing.
      assert.equal(button.props["aria-describedby"], shown.props.id);
      assert.equal(button.props["aria-expanded"], true);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("opens on hover too, so the two ways of asking reach the same sentence", async () => {
    const view = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const button = mark(view);
      await act(async () => { button.props.onMouseEnter(); });
      assert.equal(tooltip(view)?.props.children, HINT);
      // Moving the pointer off the mark towards the text does not close it: the
      // hover target is the wrapper, and the text is its child (#1646 review).
      await act(async () => { button.props.onMouseLeave?.(); });
      assert.ok(tooltip(view), "leaving the mark closed the text the pointer was heading for");
      await act(async () => { hintWrapper(view).props.onMouseLeave(); });
      assert.equal(tooltip(view), undefined, "leaving the row left the explanation open");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("closes on Escape without letting the dialog take the key", async () => {
    const view = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const button = mark(view);
      await act(async () => { button.props.onFocus(); });
      assert.ok(tooltip(view), "the explanation did not open");
      let stopped = false;
      await act(async () => {
        button.props.onKeyDown({ key: "Escape", stopPropagation: () => { stopped = true; } });
      });
      assert.equal(tooltip(view), undefined, "Escape did not close the explanation");
      // The settings dialog also closes on Escape; an open explanation is the
      // nearer thing, so the key stops here and the page stays where it is.
      assert.equal(stopped, true, "Escape also reached the dialog");
      assert.equal(mark(view).props["aria-expanded"], false);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("keeps a status row's sentence visible, because the hint is the state", async () => {
    const view = await mount(<Row hint="沙箱内执行" title="沙箱" tone="status"><span /></Row>);
    try {
      const painted = markup(view);
      assert.equal(painted.includes("沙箱内执行"), true, "a status sentence was hidden behind a tooltip");
      assert.equal(painted.includes("row-hint-affordance"), false, "a status row grew a mark it does not need");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("keeps a row that asks to stay visible visible", async () => {
    // The restart clause is the only thing that explains the window right after
    // a flip, so it is named explicitly rather than inferred from the shape.
    const view = await mount(<Row hint="重启应用后生效。" hintVisible title="直接执行"><span /></Row>);
    try {
      const painted = markup(view);
      assert.equal(painted.includes("重启应用后生效。"), true, "the restart clause was hidden");
      assert.equal(painted.includes("row-hint-affordance"), false);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("keeps an error or blocked reason on the page while the explanation hides", async () => {
    // `note` is the third line of a row: a failure or a disabled reason has to
    // be read, not hovered for (#1638 keeps error lines inline).
    const view = await mount(
      <Row hint={HINT} note={<small className="row-note is-error">网络设置写入失败</small>} title="单轮超时"><span /></Row>,
    );
    try {
      const painted = markup(view);
      assert.equal(painted.includes("网络设置写入失败"), true, "an error line was moved behind the mark");
      assert.equal(painted.includes(HINT), false, "the explanation was painted again");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("lets activation keep the explanation focus or hover already opened", async () => {
    // Focus and hover open the mark on their own. A click, or the Space that a
    // browser fires on a focused button, must open it too — not toggle it shut,
    // which is what made the first press remove the text it had just shown
    // (review 2026-11-30).
    const view = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const button = mark(view);
      await act(async () => { button.props.onFocus(); });
      assert.ok(tooltip(view), "focus did not open the explanation");
      await act(async () => { button.props.onClick(); });
      assert.ok(tooltip(view), "the click closed the explanation focus had opened");
      assert.equal(mark(view).props["aria-expanded"], true);

      await act(async () => { hintWrapper(view).props.onMouseLeave(); });
      assert.equal(tooltip(view), undefined, "leaving the row left the explanation open");

      // Space on a focused button is a click in the browser, so the same path.
      await act(async () => { button.props.onMouseEnter(); });
      await act(async () => { button.props.onClick(); });
      assert.ok(tooltip(view), "activation removed the explanation");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
  it("names the action, not the glyph, so a screen reader says what pressing it does", async () => {
    // Review 2026-11-30 (HongyeZhou): `研究模板 !` announced punctuation and
    // never said what the button was for. The name now comes from the
    // dictionary — one key per language — while the visible glyph stays "!".
    const chinese = await mount(<Row hint={HINT} title="单轮超时"><span /></Row>);
    try {
      const name = String(mark(chinese).props["aria-label"]);
      assert.equal(name, TEXT.settings.hintAffordance("单轮超时"));
      assert.equal(name, "显示“单轮超时”的说明");
      assert.equal(name.includes("!"), false, "the name is still the glyph");
      assert.equal(String(mark(chinese).props.children), "!", "the visible glyph changed");
    } finally {
      await act(async () => { chinese.unmount(); });
    }

    setLanguage("en");
    try {
      const english = await mount(<Row hint={HINT} title="Turn timeout"><span /></Row>);
      try {
        assert.equal(String(mark(english).props["aria-label"]), "Show the explanation for “Turn timeout”");
      } finally {
        await act(async () => { english.unmount(); });
      }
    } finally {
      setLanguage("zh-CN");
    }
  });
});
