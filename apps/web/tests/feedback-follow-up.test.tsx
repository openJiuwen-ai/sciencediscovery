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

// The web dialog is the only copy without a browser journey, so the follow-up
// guards live here: compose-only fields must stay hidden and the GitHub
// fallback must not publish a saved contact the screen never shows.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { createElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { FeedbackDialog } from "../src/FeedbackDialog.js";
import { openFeedback } from "../src/feedback-open.js";
import { LocaleProvider } from "../src/i18n/index.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const HISTORY_KEY = "sciencediscovery-feedback-history";
const DRAFT_KEY = "sciencediscovery-feedback-draft";

function installBrowser(fetchImpl: typeof fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch) {
  const storage = new Map<string, string>([
    [DRAFT_KEY, JSON.stringify({ kind: "bug", body: "", contact: "a b", reproducibility: "always", impact: "minor", includeDiagnostics: true })],
    [HISTORY_KEY, JSON.stringify([{
      kind: "bug",
      receipt: "FB-AAAA-2345",
      submittedAt: "2026-12-02T03:34:53.398Z",
      title: "导出流程卡住",
      status: "submitted",
      statusCheckedAt: "2026-12-10T00:00:00.000Z",
    }])],
  ]);
  const opened: string[] = [];
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, String(value)),
    removeItem: (key: string) => void storage.delete(key),
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
  };
  install("localStorage", localStorage);
  install("fetch", fetchImpl);
  install("navigator", { clipboard: { writeText: async () => undefined }, platform: "linux", userAgent: "web-test" });
  install("window", {
    localStorage,
    open: () => ({
      document: { write: () => undefined },
      location: { replace: (url: string) => opened.push(url) },
      opener: null,
    }),
  });
  return {
    opened,
    restore: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as unknown as Record<string, unknown>)[key];
      }
    },
  };
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function buttonByText(view: ReactTestRenderer, text: string): ReactTestInstance | undefined {
  return view.root.findAllByType("button").find((button) => textOf(button).includes(text));
}

async function openFollowUp(): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer;
  await act(async () => {
    view = create(
      createElement(LocaleProvider, { initialLocale: "zh-CN", children: createElement(FeedbackDialog) }),
    );
  });
  await act(async () => { openFeedback({ followUpReceipt: "FB-AAAA-2345", diagnostics: "diag-line /home/alice/secret" }); });
  return view!;
}

describe("the web feedback dialog in follow-up mode", () => {
  it("hides the compose-only fields and their contact error", async () => {
    const browser = installBrowser();
    try {
      const view = await openFollowUp();
      assert.equal(view.root.findAllByProps({ className: "feedback-kind" }).length, 0);
      assert.equal(view.root.findAllByProps({ className: "feedback-contact" }).length, 0);
      assert.equal(view.root.findAllByProps({ className: "feedback-issue-link" }).length, 0);
      assert.ok(!view.toJSON() || !JSON.stringify(view.toJSON()).includes("这看起来不像邮箱或 GitHub 用户名"));
      await act(async () => { view.unmount(); });
    } finally {
      browser.restore();
    }
  });

  it("keeps a saved contact out of the GitHub fallback URL", async () => {
    const browser = installBrowser();
    try {
      const view = await openFollowUp();
      const body = view.root.findAllByProps({ className: "feedback-body" })[0]!;
      await act(async () => {
        (body.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "补充：第三步的日志显示连接被拒绝。" } });
      });
      const submit = buttonByText(view, "提交补充")!;
      assert.ok(submit);
      await act(async () => { await (submit.props.onClick as () => Promise<void>)(); });
      const fallback = buttonByText(view, "改用 GitHub 提交")!;
      assert.ok(fallback, "the failure view should offer the GitHub fallback");
      await act(async () => { fallback.props.onClick(); });

      assert.equal(browser.opened.length, 1);
      const url = decodeURIComponent(browser.opened[0]!);
      assert.match(url, /补充：第三步的日志显示连接被拒绝/);
      const issueBody = new URL(browser.opened[0]!).searchParams.get("body") ?? "";
      assert.ok(issueBody.includes("回执码: FB-AAAA-2345"), "the issue body itself, not only the title, must name the report");
      assert.ok(!url.includes("联系方式"));
      assert.ok(!url.includes("反馈类型"));
      assert.ok(!url.includes("出现频率"));
      assert.ok(!url.includes("影响程度"));
      assert.ok(!url.includes("诊断"));
      assert.ok(!url.includes("diag-line"));
      assert.ok(!url.includes("a b"));
      await act(async () => { view.unmount(); });
    } finally {
      browser.restore();
    }
  });
});
