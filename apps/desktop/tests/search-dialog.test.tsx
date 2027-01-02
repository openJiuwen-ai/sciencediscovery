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
// The runner compiles JSX with the classic runtime, so React has to be in scope.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { groupsFor, searchDetail, searchSnippet } from "../src/app/session-search.js";
import type { WorkbenchSearchResult } from "../src/api/types.js";
import { getLanguage, setLanguage } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { SearchDialog, type SearchKindFilter } from "../src/views/SearchDialog.js";

const noop = () => {};

function hit(
  kind: "project" | "session" | "artifact",
  label: string,
  updatedAt: string,
  over: Record<string, unknown> = {},
): WorkbenchSearchResult {
  return { detail: "", id: `${kind}:${label}`, kind, label, projectId: "p1", updatedAt, ...over } as WorkbenchSearchResult;
}

function answer(list: WorkbenchSearchResult[], over: Record<string, unknown> = {}) {
  return { hasMore: false, limit: 20, offset: 0, results: list, total: list.length, ...over };
}

function render(
  over: {
    error?: string;
    kind?: SearchKindFilter;
    moreBusy?: boolean;
    onMore?: () => void;
    query?: string;
    results?: ReturnType<typeof answer>;
  } = {},
): string {
  return renderToStaticMarkup(
    <SearchDialog
      error={over.error}
      kind={over.kind ?? "all"}
      moreBusy={over.moreBusy ?? false}
      onClose={noop}
      onKind={noop}
      onMore={over.onMore ?? noop}
      onPick={noop}
      onQuery={noop}
      onRetry={noop}
      query={over.query ?? "本周"}
      results={over.results}
    />,
  );
}

test("each group is newest first, and the kinds keep their own order", () => {
  // The route promises no order, so the dialog sorts. Two Sessions out of order
  // and one older than both prove the group's own sort rather than the input's.
  const groups = groupsFor(
    [
      hit("artifact", "figure.png", "2026-01-04T00:00:00.000Z"),
      hit("session", "较早", "2026-01-01T00:00:00.000Z"),
      hit("session", "较新", "2026-01-03T00:00:00.000Z"),
      hit("project", "材料", "2026-01-02T00:00:00.000Z"),
    ],
    "all",
  );
  assert.deepEqual(groups.map((group) => group.kind), ["project", "session", "artifact"]);
  assert.deepEqual(groups[1]?.results.map((result) => result.label), ["较新", "较早"]);
});

test("全部 groups the hits under three headings, and 项目 shows only Projects", () => {
  const all = render({
    results: answer([
      hit("artifact", "figure.png", "2026-01-04T00:00:00.000Z"),
      hit("session", "本周实验", "2026-01-03T00:00:00.000Z"),
      hit("project", "材料", "2026-01-02T00:00:00.000Z"),
    ]),
  });
  const heading = (name: string) => all.indexOf(`search-panel-heading">${name}<`);
  const [project, session, artifact] = [heading("项目"), heading("会话"), heading("产物")];
  assert.ok(project >= 0 && session >= 0 && artifact >= 0, "a group heading is missing");
  assert.ok(project < session && session < artifact, "the headings are not 项目 → 会话 → 产物");
  assert.ok(all.indexOf("材料") < all.indexOf("本周实验"), "the groups are not drawn in that order");

  const onlyProjects = render({
    kind: "project",
    results: answer([
      hit("artifact", "figure.png", "2026-01-04T00:00:00.000Z"),
      hit("project", "材料", "2026-01-02T00:00:00.000Z"),
    ]),
  });
  assert.match(onlyProjects, /材料/u);
  assert.doesNotMatch(onlyProjects, /figure\.png/u, "a kind shows only its own hits");
});

test("every hit carries the mark of its kind", () => {
  const markup = render({
    results: answer([
      hit("project", "材料研究", "2026-10-06T00:00:00.000Z"),
      hit("session", "probe run", "2026-10-05T00:00:00.000Z"),
      hit("artifact", "probe-figure.png", "2026-10-04T00:00:00.000Z", { path: "out/probe-figure.png" }),
    ]),
  });
  assert.equal((markup.match(/class="search-hit-icon"/gu) ?? []).length, 3);
});

test("the footer is the only filter, and it offers 全部 / 项目 / 会话 / 产物", () => {
  const markup = render({ results: answer([hit("project", "材料", "2026-01-02T00:00:00.000Z")]) });
  const foot = markup.slice(markup.indexOf('class="search-panel-foot"'));
  for (const word of ["全部", "项目", "会话", "产物"]) {
    assert.match(foot, new RegExp(`>${word}<`, "u"), `${word} is missing from the footer`);
  }
  const pressed = foot.match(/aria-pressed="true"[^>]*>([^<]+)</u);
  assert.equal(pressed?.[1], "全部", "全部 is the resting kind");
});

test("a failure and an empty answer each say their own thing", () => {
  const failed = render({ error: "boom", results: undefined });
  assert.match(failed, /class="search-panel-note is-error" role="alert">boom/u);
  assert.match(failed, />重试</u);

  const empty = render({ query: "晶", results: answer([]) });
  assert.match(empty, /没有匹配「晶」/u, "the empty state names the query");
});

test("a truncated answer adds nothing: the rows it drew are the answer", () => {
  // The dialog used to count what it held back and tell the reader to keep
  // typing. The owner's call is that the list is the answer and a line
  // explaining how search works is noise around it.
  const results = answer(
    [
      hit("project", "材料", "2026-01-02T00:00:00.000Z"),
      hit("artifact", "figure.png", "2026-01-04T00:00:00.000Z"),
    ],
    { hasMore: true, total: 9 },
  );
  const all = render({ results });
  assert.match(all, /材料/u, "the rows are still drawn");
  assert.doesNotMatch(all, /条结果/u, "全部 counts nothing back to the reader");
  assert.doesNotMatch(all, /继续输入/u, "and never explains how to search");

  const onlyProjects = render({ kind: "project", results });
  assert.match(onlyProjects, /材料/u, "a kind draws its own rows");
  assert.doesNotMatch(onlyProjects, /继续输入/u, "and adds no note either");
});

test("nothing typed yet asks for a query instead of claiming an empty answer", () => {
  const markup = render({ query: "", results: undefined });
  assert.match(markup, /输入以搜索会话、项目和产物，也会搜索会话中的消息正文。/u, "an untouched field asks for a query");
  assert.doesNotMatch(markup, /没有匹配/u, "an untouched field is not an empty answer");
});

test("a Session found by its message text shows the matching line on its own row", () => {
  const longProject = "材料与晶体结构联合研究项目材料与晶体结构联合研究项目材料与晶体结构联合研究项目";
  const markup = render({
    query: "crystal",
    results: answer([
      hit("session", "本周实验", "2026-01-03T00:00:00.000Z", {
        projectName: longProject,
        snippet: "We grew a crystal at 300 K",
      }),
    ]),
  });
  assert.match(markup, new RegExp(longProject, "u"), "the long Project name is still drawn");
  assert.match(markup, /class="search-hit-snippet">We grew a crystal at 300 K/u, "the matching line is its own row");
  assert.equal(searchDetail(hit("session", "a", "2026-01-01T00:00:00.000Z", { projectName: "材料", snippet: "…crystal…" })), "材料",
    "the Project line does not absorb the snippet");
  assert.equal(searchSnippet(hit("session", "a", "2026-01-01T00:00:00.000Z", { snippet: "…crystal…" })), "…crystal…");
  assert.equal(searchSnippet(hit("artifact", "f", "2026-01-01T00:00:00.000Z", { projectName: "材料", snippet: "…crystal…" })), "…crystal…",
    "an artifact found by its body carries its matching line, like a Session");
  const plain = render({ results: answer([hit("artifact", "figure.png", "2026-01-04T00:00:00.000Z", { projectName: "材料" })]) });
  assert.doesNotMatch(plain, /search-hit-snippet/u, "a hit without a snippet keeps the old two-line row");
});

test("the hint and empty state say message text is searched, in both languages", () => {
  for (const text of [ZH, EN]) {
    assert.doesNotMatch(text.sidebar.searchHint, /not message text|不包含消息正文/u);
    assert.doesNotMatch(text.sidebar.searchEmpty("q"), /not message text|不包含消息正文/u);
  }
  assert.match(ZH.sidebar.searchHint, /消息正文/u);
  assert.match(ZH.sidebar.searchEmpty("q"), /消息正文/u);
  assert.match(EN.sidebar.searchHint, /messages inside a session/u);
  assert.match(EN.sidebar.searchEmpty("q"), /messages inside a session/u);

  setLanguage("en");
  try {
    const empty = render({ query: "crystal", results: answer([]) });
    assert.match(empty, /Nothing matches &quot;crystal&quot;\. Search matches names, titles and messages inside a session\./u);
  } finally {
    setLanguage("zh-CN");
  }
  assert.equal(getLanguage(), "zh-CN");
});

test("a truncated result set says so and offers the next page", () => {
  // #1729: the route already counts the whole match set; the dialog used to
  // drop those fields and let the first page look complete.
  const list = [hit("session", "会话一", "2026-01-01T00:00:00.000Z")];
  const html = render({ results: answer(list, { hasMore: true, total: 300 }) });
  assert.match(html, /search-panel-more/, "the footer row is drawn");
  assert.match(html, /已显示 1 条，共 300 条/);
  assert.match(html, /加载更多/);
});

test("a complete result set has no footer row", () => {
  const html = render({ results: answer([hit("session", "会话一", "2026-01-01T00:00:00.000Z")]) });
  assert.doesNotMatch(html, /search-panel-more/);
  assert.doesNotMatch(html, /加载更多/);
});

test("the next-page button is disabled while a page is on its way", () => {
  const list = [hit("session", "会话一", "2026-01-01T00:00:00.000Z")];
  const html = render({ moreBusy: true, results: answer(list, { hasMore: true, total: 300 }) });
  assert.match(html, /class="search-panel-more-button" disabled=""/);
});

test("under a kind filter the row says only that more exist", () => {
  // The totals describe every kind, so printing them under 项目 would contradict
  // the rows on screen (#1729's acceptance asks the two to agree).
  const list = [hit("project", "膜分离项目", "2026-01-01T00:00:00.000Z")];
  const html = render({ kind: "project", results: answer(list, { hasMore: true, total: 300 }) });
  assert.match(html, /还有更多结果/);
  assert.doesNotMatch(html, /已显示 1 条/);
});

test("a kind with no hit on the loaded page keeps the way to the next one", () => {
  // #1729's F9: while pages remain, "nothing matches" would be a claim about the
  // whole query — this kind simply has no hit inside what was loaded.
  const list = [hit("project", "膜分离项目", "2026-01-01T00:00:00.000Z")];
  const html = render({ kind: "session", results: answer(list, { hasMore: true, total: 300 }) });
  assert.match(html, /还有更多结果/);
  assert.doesNotMatch(html, /没有匹配/);
  assert.match(html, /search-panel-more/);
  assert.match(html, /加载更多/);
});

test("a kind with no hit and nothing left does show the empty state", () => {
  const list = [hit("project", "膜分离项目", "2026-01-01T00:00:00.000Z")];
  const html = render({ kind: "session", results: answer(list) });
  assert.match(html, /没有匹配/);
  assert.doesNotMatch(html, /search-panel-more/);
});

test("an artifact found by its body shows the line, and a name hit says why it has none", () => {
  // F/G (#1687): the line under an artifact is the same row a Session hit gets,
  // and a hit whose body could not be searched explains the absence instead of
  // leaving a name with nothing under it.
  const content = render({
    query: "membrane",
    results: answer([hit("artifact", "notes.md", "2026-01-02T00:00:00.000Z", {
      projectName: "材料",
      sessionTitle: "本周实验",
      snippet: "membrane pressure rose 8%",
    })]),
  });
  assert.match(content, /class="search-hit-snippet">membrane pressure rose 8%/u, "the body's line rides under the name");

  const binary = render({
    query: "membrane",
    results: answer([hit("artifact", "membrane-pressure.pdf", "2026-01-02T00:00:00.000Z", { contentUnsearchable: "binary" })]),
  });
  assert.match(binary, /class="search-hit-note">内容不可检索（二进制文件）/u, "the reason block A gave is the reason printed");
  assert.doesNotMatch(binary, /search-hit-snippet/u, "a name hit has no matching line to show");

  for (const [reason, words] of [["too_large", /内容不可检索（超过 2 MB）/u], ["not_text", /内容不可检索（非文本文件）/u]] as const) {
    const markup = render({
      query: "membrane",
      results: answer([hit("artifact", "f", "2026-01-02T00:00:00.000Z", { contentUnsearchable: reason })]),
    });
    assert.match(markup, words, `${reason} has its own words`);
  }

  const searchable = render({
    query: "membrane",
    results: answer([hit("artifact", "notes.md", "2026-01-02T00:00:00.000Z", { projectName: "材料" })]),
  });
  assert.doesNotMatch(searchable, /search-hit-note/u, "a row that never said anything about its body stays quiet");

  setLanguage("en");
  try {
    const english = render({
      query: "membrane",
      results: answer([hit("artifact", "f", "2026-01-02T00:00:00.000Z", { contentUnsearchable: "too_large" })]),
    });
    assert.match(english, /Content not searchable \(over 2 MB\)/u);
  } finally {
    setLanguage("zh-CN");
  }
});
