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


import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "../src/i18n/index.js";

import {
  addToastToQueue,
  removeToastFromQueue,
  toastAutoDismissDelay,
  ToastViewport,
  type Toast,
} from "../src/Toasts.js";

const toasts: Toast[] = [
  { detail: "Global scope", id: 1, title: "Settings saved", tone: "success" },
  { id: 2, title: "Run failed", tone: "error" },
];

test("renders toast tones, titles, details, and dismiss actions", () => {
  const html = renderToStaticMarkup(createElement(ToastViewport, { onDismiss: () => undefined, toasts }));

  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /class="toast success"/);
  assert.match(html, /class="toast error"/);
  assert.match(html, /Settings saved/);
  assert.match(html, /Global scope/);
  assert.match(html, /aria-label="Dismiss notification"/);
  assert.match(html, /title="Dismiss notification"/);
});

test("renders nothing when the toast queue is empty", () => {
  const html = renderToStaticMarkup(createElement(ToastViewport, { onDismiss: () => undefined, toasts: [] }));

  assert.equal(html, "");
});

test("run diagnostics are escaped inside a closed, localized disclosure", () => {
  for (const [initialLocale, label] of [["en", "Technical details"], ["zh-CN", "技术详情"]] as const) {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale,
      children: createElement(ToastViewport, { onDismiss: () => undefined, toasts: [{
        detail: "Retry the task", technicalDetail: "<provider> low-level error", id: 1, title: "Run failed", tone: "error",
      }] }),
    }));
    assert.ok(html.includes(`<summary>${label}</summary>`));
    assert.match(html, /<details class="toast-technical-details"><summary>/);
    assert.match(html, /<pre>&lt;provider&gt; low-level error<\/pre>/);
    assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  }
});

test("distinct diagnostics with the same recovery guidance remain accessible", () => {
  const failure: Toast = { detail: "Retry the task", technicalDetail: "first failure", id: 1, title: "Run failed", tone: "error" };
  let queue = addToastToQueue([], failure);
  queue = addToastToQueue(queue, { ...failure, id: 2 });
  queue = addToastToQueue(queue, { ...failure, technicalDetail: "second failure", id: 3 });
  assert.deepEqual(queue.map((toast) => toast.id), [1, 3]);
});

test("error notifications never receive an automatic dismiss delay", () => {
  assert.equal(toastAutoDismissDelay("error"), undefined);
  assert.equal(toastAutoDismissDelay("success"), 4_500);
  assert.equal(toastAutoDismissDelay("info"), 4_500);
});

test("transient queue pressure never evicts an existing error", () => {
  const persistent: Toast = { id: 1, title: "A task model is required", tone: "error" };
  let queue = addToastToQueue([], persistent);

  for (let id = 2; id <= 7; id += 1) {
    queue = addToastToQueue(queue, { id, title: `Saved ${id}`, tone: "success" });
  }

  assert.deepEqual(queue.filter((toast) => toast.tone === "error"), [persistent]);
  assert.deepEqual(queue.filter((toast) => toast.tone !== "error").map((toast) => toast.id), [4, 5, 6, 7]);
});

test("a rejected token cannot grow the notification column past a dialog", () => {
  // One wrong access token fails every startup request with the same body, and
  // each wrong-token save re-runs them all. Before duplicates collapsed, this
  // reached ten persistent toasts and covered the settings dialog footer.
  const unauthorized = (id: number): Toast => ({ detail: "Unauthorized", id, title: "Request error", tone: "error" });
  let queue: Toast[] = [];

  for (let attempt = 0; attempt < 4; attempt += 1) {
    for (let request = 0; request < 5; request += 1) {
      queue = addToastToQueue(queue, unauthorized(attempt * 5 + request + 1));
    }
  }

  assert.deepEqual(queue, [unauthorized(1)]);
});

test("a different failure still gets its own notification", () => {
  let queue = addToastToQueue([], { detail: "Unauthorized", id: 1, title: "Request error", tone: "error" });

  queue = addToastToQueue(queue, { detail: "Gateway is unavailable", id: 2, title: "Request error", tone: "error" });
  queue = addToastToQueue(queue, { detail: "Could not save model", id: 3, title: "Settings error", tone: "error" });

  assert.deepEqual(queue.map((toast) => toast.detail), ["Unauthorized", "Gateway is unavailable", "Could not save model"]);
});

test("a failure that recurs after the user dismissed it notifies again", () => {
  const failure: Toast = { detail: "Unauthorized", id: 1, title: "Request error", tone: "error" };
  const queue = addToastToQueue([], failure);

  const afterDismiss = removeToastFromQueue(queue, failure.id);
  const repeated = addToastToQueue(afterDismiss, { ...failure, id: 2 });

  assert.deepEqual(repeated.map((toast) => toast.id), [2]);
});

test("collapsing duplicates leaves transient eviction untouched", () => {
  let queue = addToastToQueue([], { id: 1, title: "Run failed", tone: "error" });

  for (let id = 2; id <= 7; id += 1) {
    queue = addToastToQueue(queue, { detail: `Session ${id}`, id, title: "Session created", tone: "success" });
  }

  assert.deepEqual(queue.filter((toast) => toast.tone === "error").map((toast) => toast.id), [1]);
  assert.deepEqual(queue.filter((toast) => toast.tone !== "error").map((toast) => toast.id), [4, 5, 6, 7]);
});

test("an explicit dismiss removes only the selected error", () => {
  const queue: Toast[] = [
    { id: 1, title: "First failure", tone: "error" },
    { id: 2, title: "Second failure", tone: "error" },
  ];

  assert.deepEqual(removeToastFromQueue(queue, 1), [queue[1]]);
});

test("the toast names the recorded stream cause in the active language", () => {
  // The backend appends a stable English token to a fixed upstream string. The
  // helper that reads it back is covered elsewhere; this asserts the viewport
  // actually draws the sentence, so deleting the toast line turns this red.
  const technicalDetail = "interaction round execution failed: model stream network; gateway request chatcmpl-4d5e6f7a";
  for (const [initialLocale, cause] of [
    ["en", "The gateway recorded the most recent model stream stopping partway through."],
    ["zh-CN", "网关记录到最近一次模型流中途停止。"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale,
      children: createElement(ToastViewport, { onDismiss: () => undefined, toasts: [{
        detail: "Retry the task", technicalDetail, id: 1, title: "Run failed", tone: "error",
      }] }),
    }));

    assert.match(html, /<p class="toast-stream-cause">/, initialLocale);
    assert.ok(html.includes(cause), `${initialLocale} must render its own sentence`);
    // The evidence itself is kept verbatim below the sentence.
    assert.ok(html.includes("model stream network; gateway request chatcmpl-4d5e6f7a"), initialLocale);
  }
});

test("a diagnostic with no readable stream class draws no cause line", () => {
  // A class this build cannot name must leave the disclosure as it was rather
  // than inventing wording for it.
  for (const technicalDetail of [
    "interaction round execution failed",
    "interaction round execution failed: model stream quantum_flux; gateway request chatcmpl-1",
  ]) {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en",
      children: createElement(ToastViewport, { onDismiss: () => undefined, toasts: [{
        detail: "Retry the task", technicalDetail, id: 1, title: "Run failed", tone: "error",
      }] }),
    }));

    assert.doesNotMatch(html, /toast-stream-cause/, technicalDetail);
    assert.ok(html.includes("interaction round execution failed"), "the raw text is still shown");
  }
});
