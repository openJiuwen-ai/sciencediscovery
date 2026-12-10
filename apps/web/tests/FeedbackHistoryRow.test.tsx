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

// The history row has to answer "which report is this" without the user
// opening anything: the stored title leads, the description follows, and the
// receipt stays visible for support. Records written before those fields
// existed must not render "undefined" (#1752).

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { FeedbackHistoryRow } from "../src/FeedbackHistoryRow.js";
import type { FeedbackRecord } from "../src/feedback-store.js";

const labels = { deleteLabel: "删除", kindLabel: "遇到问题", statusLabel: "已提交" };
const noop = () => {};

function render(record: FeedbackRecord): string {
  return renderToStaticMarkup(
    createElement(FeedbackHistoryRow, { record, ...labels, onDelete: noop }),
  );
}

describe("the feedback history row", () => {
  it("leads with the title and excerpt, and keeps the receipt for support", () => {
    const html = render({
      excerpt: "运行到第三步时卡住，重试也一样。",
      kind: "bug",
      receipt: "FB-AAAA-1111",
      status: "submitted",
      submittedAt: "2026-12-02T03:34:53.398Z",
      title: "导出流程卡住",
    });

    assert.match(html, /feedback-history-title[^>]*>导出流程卡住</);
    assert.match(html, /feedback-history-excerpt[^>]*>运行到第三步时卡住，重试也一样。</);
    assert.ok(html.indexOf("导出流程卡住") < html.indexOf("运行到第三步"), "the title leads the excerpt");
    assert.ok(html.indexOf("运行到第三步") < html.indexOf("FB-AAAA-1111"), "the excerpt leads the receipt");
    assert.match(html, /FB-AAAA-1111/);
    assert.match(html, /遇到问题 · <span class="feedback-history-status">已提交<\/span>/u);
  });

  it("falls back to the receipt when an old record has no title or excerpt", () => {
    const legacy: FeedbackRecord = {
      kind: "bug",
      receipt: "FB-BBBB-2222",
      status: "submitted",
      submittedAt: "2026-12-02T03:34:53.398Z",
    };
    const html = render(legacy);

    assert.match(html, /FB-BBBB-2222/);
    assert.doesNotMatch(html, /undefined/);
    assert.equal(html.split("FB-BBBB-2222").length - 1, 1, "the fallback must not print the receipt twice");
  });

  it("renders the real status, the result text and a refresh control", () => {
    const html = renderToStaticMarkup(
      createElement(FeedbackHistoryRow, {
        record: {
          kind: "bug",
          receipt: "FB-DDDD-4444",
          result: "已在最新版本修复。",
          status: "resolved",
          submittedAt: "2026-12-02T03:34:53.398Z",
          title: "导出流程卡住",
        },
        deleteLabel: "删除",
        kindLabel: "遇到问题",
        statusLabel: "已完成",
        refreshLabel: "刷新进展",
        resultLabel: "处理结果",
        onDelete: noop,
        onRefresh: noop,
      }),
    );

    assert.match(html, />已完成</);
    assert.match(html, /处理结果/);
    assert.match(html, /已在最新版本修复。/);
    assert.match(html, /aria-label="刷新进展"/);
  });

  it("gives refresh and delete their own classes so the hover tones stay distinct", () => {
    const html = renderToStaticMarkup(
      createElement(FeedbackHistoryRow, {
        record: {
          kind: "bug",
          receipt: "FB-AAAA-2345",
          status: "received",
          submittedAt: "2026-12-02T03:34:53.398Z",
          title: "导出流程卡住",
        },
        deleteLabel: "删除",
        kindLabel: "遇到问题",
        statusLabel: "已受理",
        refreshLabel: "刷新进展",
        onDelete: noop,
        onRefresh: noop,
      }),
    );

    assert.match(html, /class="icon-button feedback-refresh"/);
    assert.match(html, /class="icon-button feedback-delete"/);
  });

  it("offers a follow-up control beside refresh", () => {
    const html = renderToStaticMarkup(
      createElement(FeedbackHistoryRow, {
        record: {
          kind: "bug",
          receipt: "FB-AAAA-2345",
          status: "received",
          submittedAt: "2026-12-02T03:34:53.398Z",
          title: "导出流程卡住",
        },
        deleteLabel: "删除",
        followUpLabel: "补充信息",
        kindLabel: "遇到问题",
        statusLabel: "已受理",
        onDelete: noop,
        onFollowUp: noop,
        onRefresh: noop,
      }),
    );
    assert.match(html, /aria-label="补充信息"/);
    assert.match(html, /feedback-followup/);
  });

  it("hides the stored result when the caller marks the lookup as failed", () => {
    const upstream = {
      kind: "bug",
      receipt: "FB-FFFF-6789",
      result: "这条结果来自上一次成功的查询。",
      status: "resolved",
      submittedAt: "2026-12-02T03:34:53.398Z",
      title: "导出流程卡住",
    } as FeedbackRecord;
    const html = renderToStaticMarkup(
      createElement(FeedbackHistoryRow, {
        record: upstream,
        deleteLabel: "删除",
        kindLabel: "遇到问题",
        statusLabel: "查询失败",
        showResult: false,
        onDelete: noop,
      }),
    );

    assert.match(html, /查询失败/);
    assert.doesNotMatch(html, /这条结果来自上一次成功的查询/);
  });

  it("does not repeat a one-line description as both title and excerpt", () => {
    const html = render({
      excerpt: "导出流程卡住",
      kind: "bug",
      receipt: "FB-CCCC-3333",
      status: "submitted",
      submittedAt: "2026-12-02T03:34:53.398Z",
      title: "导出流程卡住",
    });

    assert.equal((html.match(/导出流程卡住/g) ?? []).length, 1);
    assert.doesNotMatch(html, /feedback-history-excerpt/);
  });
});
