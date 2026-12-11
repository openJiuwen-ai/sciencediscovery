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
import { readdirSync, readFileSync } from "node:fs";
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
      { id: 1, message: "上传成功", tone: "info", count: 1 },
      { id: 2, message: "上传失败", tone: "error", count: 1 },
    ];
    const markup = renderToStaticMarkup(<Toasts onDismiss={noop} toasts={toasts} />);

    assert.ok(markup.includes("上传成功"));
    assert.ok(markup.includes("上传失败"));
    assert.ok(markup.indexOf("上传成功") < markup.indexOf("上传失败"));
    assert.ok(markup.includes("toast-info"));
    assert.ok(markup.includes("toast-error"));
    // The stylesheet keeps `.toast` at opacity 0 until `.visible` is present;
    // a row that never carries it is in the DOM but unreadable on screen.
    // `visible` is added by `ToastRow` on the frame after it mounts (Toasts.tsx),
    // so it is not in the static markup; the tone class is what this renders.
    assert.ok(markup.includes("toast toast-info"));
    assert.ok(markup.includes("toast toast-error"));
    // Each row can be dismissed on its own, not just collectively — and its
    // control says what it does: it closes this notification, it cancels
    // nothing (#1790).
    assert.equal(markup.split(`aria-label="${TEXT.toast.dismiss}"`).length - 1, 2);
    assert.doesNotMatch(markup, new RegExp(`aria-label="${TEXT.menu.cancel}"`, "u"),
      "a toast is not an action to cancel");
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
    // One 取消 (the footer), and the top-right × answers to the shared close
    // name instead: two controls with one name was the defect (#1790).
    assert.equal(markup.split(TEXT.menu.cancel).length - 1, 1);
    assert.match(markup, new RegExp(`aria-label="${TEXT.dialog.close}"`, "u"));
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
        fieldLabel={TEXT.sessionBar.sessionTitle}
        onCancel={noop}
        onSubmit={noop}
        title={TEXT.menu.rename}
        value="旧名字"
      />,
    );

    assert.match(markup, /role="dialog"/);
    // The dialog's title already says what it is; the chip above it only repeated
    // the same word (#1710), so the header draws no eyebrow at all.
    assert.equal(markup.includes("modal-eyebrow"), false, "no eyebrow chip above the title");
    assert.ok(markup.includes('value="旧名字"'));
    assert.ok(markup.includes(TEXT.sessionBar.sessionTitle));
    assert.doesNotMatch(markup, /disabled=""/);
  });

  it("refuses an empty name and shows the placeholder", () => {
    const markup = renderToStaticMarkup(
      <PromptDialog
        accept={TEXT.menu.confirm}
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

describe("the close control of a dialog", () => {
  const request: ConfirmRequest = {
    accept: TEXT.menu.delete,
    body: "删除后无法恢复。",
    onAccept: noop,
    title: "删除会话？",
  };

  it("is named 关闭, so the footer keeps the only 取消", () => {
    const markup = renderToStaticMarkup(<ConfirmDialog onDismiss={noop} request={request} />);
    // The accessible name of a control is its `aria-label`, or its text when it
    // has none — the footer's 取消 is text, so both have to be read.
    const names = [...markup.matchAll(/<button([^>]*)>(.*?)<\/button>/gsu)].map(([, attrs, inner]) =>
      /aria-label="([^"]*)"/u.exec(attrs ?? "")?.[1] ?? (inner ?? "").replace(/<[^>]*>/gu, "").trim());
    // The × is not a second 取消: that is where this started (#1790).
    assert.ok(names.includes(TEXT.dialog.close), "the × carries the shared close name");
    assert.equal(names.filter((name) => name === TEXT.menu.cancel).length, 1, "one 取消, the footer's");
    // And no two controls in one dialog answer to the same name.
    assert.equal(new Set(names).size, names.length, "every control has its own name");
  });

  it("draws no × in the plain variant (#2427), and the footer 取消 is the named exit", () => {
    const markup = renderToStaticMarkup(
      <ConfirmDialog onDismiss={noop} request={{ ...request, eyebrow: "", variant: "plain" }} />,
    );
    const names = [...markup.matchAll(/<button([^>]*)>(.*?)<\/button>/gsu)].map(([, attrs, inner]) =>
      /aria-label="([^"]*)"/u.exec(attrs ?? "")?.[1] ?? (inner ?? "").replace(/<[^>]*>/gu, "").trim());
    // The variant is the design's one-decision drawing: no × and no chip.
    assert.ok(!names.includes(TEXT.dialog.close), "the plain confirmation draws no close control");
    assert.doesNotMatch(markup, /modal-eyebrow/u, "and no chip above the title");
    assert.match(markup, /confirm-dialog-plain/u, "the panel carries the variant class");
    assert.equal(names.filter((name) => name === TEXT.menu.cancel).length, 1, "one 取消, the footer's");
    assert.equal(new Set(names).size, names.length, "every control has its own name");
  });

  it("uses that one key in every dialog, and never 取消 for a ×", () => {
    // A source-level guard, because the point is consistency across twelve
    // components: one that drifts back to 取消 would still render fine. Split
    // on `<button` so a multi-line tag is still read as one control.
    const files: URL[] = [];
    const walk = (dir: URL): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
        if (entry.isDirectory()) walk(child);
        else if (entry.name.endsWith(".tsx")) files.push(child);
      }
    };
    // `src/` rather than `src/views/`: FeedbackDialog is a modal × that lives
    // under `src/feedback/`, and the class filter is what narrows the walk to
    // close controls (F2 on #1792).
    walk(new URL("../src/", import.meta.url));
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const chunk of source.split("<button").slice(1)) {
        if (!/className="(?:settings-)?modal-close"/u.test(chunk)) continue;
        if (!chunk.includes("aria-label={TEXT.dialog.close}")) offenders.push(file.pathname);
      }
    }
    assert.deepEqual(offenders, [], "every modal × is named by TEXT.dialog.close");
  });
});
