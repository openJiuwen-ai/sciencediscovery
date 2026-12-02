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
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { act, create } from "./support/dom-renderer.js";

import type { ConfirmRequest, Toast } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { ConfirmDialog } from "../src/views/ConfirmDialog.js";
import { PromptDialog } from "../src/views/PromptDialog.js";
import { Toasts } from "../src/views/Toasts.js";

const noop = () => {};

describe("toasts", () => {
  it("draws nothing when there is nothing to say", () => {
    assert.equal(renderToStaticMarkup(<Toasts onDismiss={noop} toasts={[]} />), "");
  });

  it("keeps the order it was given and marks the tone on each row", () => {
    const toasts: Toast[] = [
      { id: 1, message: "上传成功", tone: "info" },
      { id: 2, message: "上传失败", tone: "error" },
    ];
    const markup = renderToStaticMarkup(<Toasts onDismiss={noop} toasts={toasts} />);

    assert.ok(markup.includes("上传成功"));
    assert.ok(markup.includes("上传失败"));
    assert.ok(markup.indexOf("上传成功") < markup.indexOf("上传失败"));
    assert.ok(markup.includes("toast-info"));
    assert.ok(markup.includes("toast-error"));
    // Each row can be dismissed on its own, not just collectively.
    assert.equal(markup.split(`aria-label="${TEXT.menu.cancel}"`).length - 1, 2);
  });

  // A static render never runs effects, so the shown state has to be read from
  // a mounted row: `.toast` sits at opacity 0 in the stylesheet and only
  // `.visible` puts it on screen. A row that never carries it is in the DOM but
  // unreadable — which is how an upload refusal became a gesture the reader
  // saw no answer to.
  it("puts every row on screen by carrying the stylesheet's shown state", async () => {
    const toasts: Toast[] = [
      { id: 1, message: "上传成功", tone: "info" },
      { id: 2, message: "上传失败", tone: "error" },
    ];
    let view: any;
    await act(async () => { view = create(<Toasts onDismiss={noop} toasts={toasts} />); });
    try {
      const rows = view.root.findAll(
        (node: any) => node.type === "div" && String(node.props.className ?? "").startsWith("toast toast-"),
      );
      assert.equal(rows.length, 2);
      for (const row of rows) assert.match(row.props.className, / visible$/u);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
});

describe("the confirmation dialog", () => {
  const request: ConfirmRequest = {
    accept: TEXT.menu.delete,
    body: "删除后无法恢复，工作区里的文件也会一起删除。",
    onAccept: noop,
    title: "删除会话？",
  };

  it("prints the consequence, not a bare are-you-sure", () => {
    const markup = renderToStaticMarkup(<ConfirmDialog onDismiss={noop} request={request} />);

    assert.match(markup, /role="dialog"/);
    assert.ok(markup.includes("删除会话？"));
    assert.ok(markup.includes("删除后无法恢复"));
    assert.ok(markup.includes(request.accept));
    // Both the footer and the close button cancel the same way.
    assert.ok(markup.split(TEXT.menu.cancel).length - 1 >= 2);
    assert.ok(markup.includes(TEXT.menu.confirm));
  });

  it("lets a caller name the eyebrow", () => {
    const markup = renderToStaticMarkup(
      <ConfirmDialog
        onDismiss={noop}
        request={{ ...request, eyebrow: "归档" }}
      />,
    );

    assert.ok(markup.includes("归档"));
    assert.ok(!markup.includes(`>${TEXT.menu.confirm}</span>`));
  });

  it("can drop the eyebrow and lead with a warning triangle", () => {
    const markup = renderToStaticMarkup(
      <ConfirmDialog
        onDismiss={noop}
        request={{ ...request, body: "退出后，模型将不可用", eyebrow: "", title: "确认退出", warning: true }}
      />,
    );

    // No chip at all — not even the default 确认.
    assert.ok(!markup.includes("modal-eyebrow"));
    assert.ok(markup.includes("确认退出"));
    assert.ok(markup.includes("modal-body-warning"));
    assert.ok(markup.includes("<svg"));
    assert.ok(markup.includes("退出后，模型将不可用"));
  });
});

describe("the one-field prompt", () => {
  it("starts from the current value and can be submitted", () => {
    const markup = renderToStaticMarkup(
      <PromptDialog
        accept={TEXT.menu.confirm}
        eyebrow={TEXT.menu.rename}
        fieldLabel={TEXT.sessionBar.sessionTitle}
        onCancel={noop}
        onSubmit={noop}
        title={TEXT.menu.rename}
        value="旧名字"
      />,
    );

    assert.match(markup, /role="dialog"/);
    assert.ok(markup.includes('value="旧名字"'));
    assert.ok(markup.includes(TEXT.sessionBar.sessionTitle));
    assert.doesNotMatch(markup, /disabled=""/);
  });

  it("refuses an empty name and shows the placeholder", () => {
    const markup = renderToStaticMarkup(
      <PromptDialog
        accept={TEXT.menu.confirm}
        eyebrow={TEXT.menu.rename}
        fieldLabel={TEXT.sessionBar.sessionTitle}
        onCancel={noop}
        onSubmit={noop}
        placeholder="给会话起个名字"
        title={TEXT.menu.rename}
      />,
    );

    assert.ok(markup.includes('value=""'));
    assert.ok(markup.includes('placeholder="给会话起个名字"'));
    assert.match(markup, /disabled=""/);
  });
});

describe("confirm dialog eyebrow", () => {
  const request = (over: Partial<ConfirmRequest> = {}): ConfirmRequest => ({
    accept: TEXT.menu.delete,
    body: "Project 演示项目 and everything in it will be deleted.",
    onAccept: noop,
    title: "演示项目",
    ...over,
  });

  const markup = (over: Partial<ConfirmRequest> = {}) =>
    renderToStaticMarkup(React.createElement(ConfirmDialog, { onDismiss: noop, request: request(over) }));

  it("draws no chip over a delete confirmation, and keeps the dialog itself", () => {
    const out = markup({ eyebrow: "" });
    assert.doesNotMatch(out, /modal-eyebrow/u, "no blue chip above a 删除 button");
    assert.match(out, /演示项目/u, "the title, the thing being deleted, is still there");
    assert.match(out, /will be deleted/u, "and the consequence");
    assert.match(out, new RegExp(TEXT.menu.delete, "u"), "the confirm button keeps its label");
    assert.match(out, new RegExp(TEXT.menu.cancel, "u"), "and the cancel button");
  });

  it("drops a chip that only repeats the confirm button", () => {
    // The guard, not the call site: a caller that passes 删除 again still gets
    // no chip, so the chip cannot come back through a copy-paste.
    assert.doesNotMatch(markup({ accept: TEXT.menu.delete, eyebrow: TEXT.menu.delete }), /modal-eyebrow/u);
  });

  it("keeps the chip on a dialog that names its own context", () => {
    const out = markup({ accept: TEXT.menu.confirm, eyebrow: "主机 A", title: "删除主机？" });
    assert.match(out, /modal-eyebrow[^>]*>主机 A</u, "a context name is information and stays");
  });

  it("still shows the default chip when a dialog passes none", () => {
    assert.match(markup({ accept: TEXT.menu.confirm, eyebrow: undefined }), /modal-eyebrow/u);
  });
});

describe("the typed-name gate in front of a Project", () => {
  const guarded: ConfirmRequest = {
    accept: TEXT.menu.delete,
    body: TEXT.errors.deleteProjectWarning("膜分离项目"),
    onAccept: noop,
    requireTypedName: "膜分离项目",
    title: "膜分离项目",
  };

  it("stays disabled until the name is typed exactly", async (t) => {
    // The dialog registers its Escape handler on `document`; this file renders
    // to a string elsewhere, so give the hook the object it expects.
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: new EventTarget() });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "document", previous);
      else Reflect.deleteProperty(globalThis, "document");
    });
    let view: any;
    await act(async () => { view = create(<ConfirmDialog onDismiss={noop} request={guarded} />); });
    try {
      const acceptButton = () => view.root.find((node: any) => node.type === "button" && node.props.className === "primary-button");
      const field = () => view.root.find((node: any) => node.type === "input" && node.props.className === "field-input");
      assert.equal(acceptButton().props.disabled, true, "an empty field keeps 删除 disabled");
      await act(async () => { field().props.onChange({ target: { value: "膜分离" } }); });
      assert.equal(acceptButton().props.disabled, true, "a partial name is not enough");
      await act(async () => { field().props.onChange({ target: { value: "膜分离项目 " } }); });
      assert.equal(acceptButton().props.disabled, true, "a trailing space is not the name either");
      await act(async () => { field().props.onChange({ target: { value: "膜分离项目" } }); });
      assert.equal(acceptButton().props.disabled, false, "the exact name enables it");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("accepts from the keyboard once the name matches", async (t) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: new EventTarget() });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "document", previous);
      else Reflect.deleteProperty(globalThis, "document");
    });
    let accepted = 0;
    let dismissed = 0;
    const request: ConfirmRequest = {
      ...guarded,
      onAccept: () => {
        accepted += 1;
      },
    };
    let view: any;
    await act(async () => {
      view = create(<ConfirmDialog onDismiss={() => { dismissed += 1; }} request={request} />);
    });
    try {
      const field = () => view.root.find((node: any) => node.type === "input" && node.props.className === "field-input");
      // The field takes the focus: the reader's hands are already on the
      // keyboard, so typing the name starts without reaching for the pointer.
      assert.equal(field().props.autoFocus, true, "the name field takes the focus");

      // Enter before the name matches does nothing. The dialog exists to make
      // the reader state what they are destroying, so a stray key must not
      // confirm it.
      await act(async () => { field().props.onKeyDown({ key: "Enter" }); });
      assert.equal(accepted, 0, "an empty field does not confirm on Enter");

      await act(async () => { field().props.onChange({ target: { value: "膜分离项目" } }); });
      // An IME's candidate-confirming Enter belongs to the IME, not to us.
      await act(async () => { field().props.onKeyDown({ isComposing: true, key: "Enter" }); });
      assert.equal(accepted, 0, "an IME Enter is not this dialog's");

      await act(async () => { field().props.onKeyDown({ key: "Enter" }); });
      assert.equal(accepted, 1, "the exact name plus Enter accepts");
      assert.equal(dismissed, 1, "and it dismisses the dialog the way the button does");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("draws no field when the caller requires no name", () => {
    const markup = renderToStaticMarkup(
      <ConfirmDialog onDismiss={noop} request={{ ...guarded, requireTypedName: undefined }} />,
    );
    assert.doesNotMatch(markup, /field-input/u, "the prompt dialog's field is not borrowed here");
    assert.doesNotMatch(markup, /输入项目名称/u);
  });
});
