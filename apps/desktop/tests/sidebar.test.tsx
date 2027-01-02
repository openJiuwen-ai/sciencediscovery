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
import { readFileSync } from "node:fs";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { takeFeedbackTab } from "../src/feedback/open.js";
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { EN } from "../src/text/en.js";
import { TEXT } from "../src/text.js";
import { RowMenu } from "../src/views/RowMenu.js";
import { searchShortcutLabel, Sidebar } from "../src/views/Sidebar.js";

import { act, create } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";

// `act` states its warnings only when the environment says it may be used; the
// interaction case below mounts a real renderer, so the flag goes on here.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const actions = { openSession: async () => {}, newSession: () => {}, createProject: async () => {} } as unknown as WorkspaceActions;

function session(id: string, title: string, updatedAt = "2026-01-01T00:00:00.000Z", projectId = "inbox") {
  return { id, projectId, title, updatedAt } as never;
}

function project(id: string, name: string) {
  return { createdAt: "2026-01-01T00:00:00.000Z", id, name } as never;
}

function render(over: Partial<Parameters<typeof Sidebar>[0]> = {}): string {
  return renderToStaticMarkup(
    <Sidebar actions={actions} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} {...over} />,
  );
}

test("the column lists the projects first and the conversations outside them last", () => {
  const markup = render({
    projects: [project("p1", "脓毒症研究")],
    recent: [session("s1", "结构比对")],
    sessionsByProject: { p1: [session("s2", "文献综述", "2026-01-02T00:00:00.000Z", "p1")] },
  });
  // 项目 leads with the fold and its own session; 会话 holds the standalone
  // conversation last. A Project's sessions never appear in 会话, and the
  // inbox's never appear under a Project — that separation is the feature.
  const projectLabel = markup.indexOf(">项目<");
  const fold = markup.indexOf("side-row side-project");
  const own = markup.indexOf("文献综述");
  const recentLabel = markup.indexOf('side-label-spaced">会话<');
  const standalone = markup.indexOf("结构比对");
  assert.ok(projectLabel >= 0 && recentLabel >= 0, "a section label is missing");
  assert.ok(projectLabel < fold && fold < own, "the projects do not lead");
  assert.ok(own < recentLabel, "the 会话 section is not below the projects");
  assert.ok(recentLabel < standalone, "the standalone session is not under the 会话 section");
});

test("a project lists its sessions most recently used first", () => {
  const markup = render({
    projects: [project("p1", "脓毒症研究")],
    sessionsByProject: {
      p1: [
        session("old", "较早的会话", "2026-01-02T00:00:00.000Z", "p1"),
        session("new", "较新的会话", "2026-01-03T00:00:00.000Z", "p1"),
      ],
    },
  });
  assert.ok(markup.indexOf("较新的会话") < markup.indexOf("较早的会话"));
});

test("Search follows Import in the new-session group and retains its dialog shortcut", () => {
  const markup = render({ onSearch: () => {}, recent: [session("s1", "结构比对")] });
  const button = markup.indexOf('class="side-new side-search-entry"');
  assert.ok(button >= 0, "the labelled Search row is missing");
  assert.match(markup.slice(Math.max(0, button - 240), button + 240), /aria-label="搜索"/u, "it is named for a screen reader");
  // #1864: the only global shortcut used to be invisible — no label said it
  // existed, so only people who read the source could find it.
  assert.match(markup.slice(Math.max(0, button - 240), button + 300), /aria-keyshortcuts="Control\+K Meta\+K"/u, "the key is announced to assistive tech");
  assert.ok(markup.includes(`title="${TEXT.sidebar.searchLabelWithShortcut("Ctrl+K")}"`), "and the tooltip names it");
  assert.ok(button < markup.indexOf('class="side-scroll"'), "Search stays in the top action group");
  assert.ok(markup.indexOf('class="side-new side-import-button"') < button, "Import precedes Search in the original action group");
  assert.match(markup.slice(button, button + 700), /<span>搜索<\/span>/u);
  assert.doesNotMatch(markup, /type="search"/, "and no field is drawn in the column at all");
  assert.doesNotMatch(markup, /search-panel/, "the dialog is not part of the resting markup");

  // A column rendered without a workspace has nothing to search.
  const bare = render({ recent: [session("s1", "结构比对")] });
  assert.doesNotMatch(bare, /side-search-entry/);
});

test("a session row carries the double-click rename as its own tooltip", () => {
  const markup = render({ recent: [session("s1", "结构比对")] });
  assert.match(markup, /title="结构比对 · 双击改名"/);
});

test("every project row can start a session inside itself", () => {
  const markup = render({ projects: [project("p1", "脓毒症研究")] });
  // The name is in the label because a column of identical `+` buttons would
  // not say which Project each one starts a session in.
  assert.match(markup, /aria-label="在「脓毒症研究」中新建会话"/);
  assert.match(markup, />新建会话</);
});

test("a project row offers rename and delete, like a session does", () => {
  // A Project is the user's own container: it can be renamed and removed whole.
  // Both live in the row's `⋯`, the same two items a session row carries, and
  // the double-click gesture is announced the same way.
  const markup = render({ projects: [project("p1", "脓毒症研究")] });
  assert.match(markup, /title="脓毒症研究 · 双击改名"/u);
  assert.match(markup, /aria-label="项目菜单"/u);
  assert.match(markup, /在「脓毒症研究」中新建会话/u);
});

test("the projects section offers a way to make one", () => {
  const markup = render();
  assert.match(markup, /title="新建项目"/);
  assert.match(markup, /side-label side-label-row/);
});

test("a project with nothing in it is quiet, and each empty section says so once", () => {
  const markup = render({ projects: [project("p1", "脓毒症研究")] });
  assert.equal(markup.split("还没有会话").length - 1, 1);
  // The fold has no sessions of its own; that is the only 暂无会话 left.
  assert.equal(markup.split("暂无会话").length - 1, 1);
  assert.doesNotMatch(markup, /还没有项目/);
  assert.doesNotMatch(markup, /暂无任务/);
});

test("a column with no projects says so instead of showing an empty fold", () => {
  const markup = render();
  assert.equal(markup.split("还没有项目").length - 1, 1);
  assert.equal(markup.split("还没有会话").length - 1, 1);
  assert.doesNotMatch(markup, /side-row side-project/);
});

test("the running session is marked on its own row, not in a section of its own", () => {
  const markup = render({
    activeSessionId: "s1",
    recent: [session("s1", "结构比对"), session("s2", "文献综述")],
    sessionRuns: { s1: { id: "r1", status: "running" } },
  });
  // One row, one spinner: the run belongs to the Session the user is looking
  // at, not to a section of its own.
  assert.equal(markup.split("side-spinner").length - 1, 1);
  assert.doesNotMatch(markup, /side-task-row/);
  const active = markup.indexOf('class="side-row side-sub is-active"');
  const spinner = markup.indexOf("side-spinner");
  assert.ok(active < spinner, "the spinner is not inside the running session's row");
  // The idle row after it carries none.
  assert.ok(spinner < markup.indexOf("文献综述"));
});

test("a background session keeps its own run indicator when another session is open", () => {
  const markup = render({
    activeSessionId: "s2",
    recent: [session("s1", "后台运行的会话"), session("s2", "正在看的会话")],
    sessionRuns: { s1: { id: "run-a", status: "running" } },
  });
  // The run belongs to s1 even though s2 is the row the reader is on. Before
  // #2167 the spinner was keyed to `active`, so switching away hid it.
  assert.equal(markup.split("side-spinner").length - 1, 1);
  const backgroundName = markup.indexOf("后台运行的会话");
  const spinner = markup.indexOf("side-spinner");
  const openName = markup.indexOf("正在看的会话");
  assert.ok(backgroundName < spinner && spinner < openName, "the spinner left the background row");
  assert.match(markup.slice(spinner - 180, spinner), new RegExp(`aria-label="${TEXT.sidebar.runStatus.running}"`, "u"));
});

test("two running sessions each show their own spinner, and the idle one shows none", () => {
  const markup = render({
    recent: [session("s1", "会话 A"), session("s2", "会话 B"), session("s3", "会话 C")],
    sessionRuns: {
      s1: { id: "run-a", status: "running" },
      s2: { id: "run-b", status: "running" },
    },
  });
  assert.equal(markup.split("side-spinner").length - 1, 2);
  assert.equal(markup.split('class="side-session-name"').length - 1, 3);
  // The third row is idle: its name and stamp, no icon or placeholder.
  const idle = markup.slice(markup.indexOf("会话 C"), markup.indexOf("</button>", markup.indexOf("会话 C")));
  assert.doesNotMatch(idle, /side-spinner|side-run-indicator/u);
});

test("blocked and queued are static, distinguishable marks rather than the running spinner", () => {
  const markup = render({
    recent: [session("s1", "等待授权"), session("s2", "排队中"), session("s3", "运行中")],
    sessionRuns: {
      s1: { id: "run-blocked", status: "blocked" },
      s2: { id: "run-queued", status: "queued" },
      s3: { id: "run-running", status: "running" },
    },
  });
  assert.equal(markup.split("side-run-blocked").length - 1, 1);
  assert.equal(markup.split("side-run-queued").length - 1, 1);
  assert.equal(markup.split("side-spinner").length - 1, 1);
  assert.match(markup, new RegExp(`aria-label="${TEXT.sidebar.runStatus.blocked}"`, "u"));
  assert.match(markup, new RegExp(`aria-label="${TEXT.sidebar.runStatus.queued}"`, "u"));
  // A blocked mark carries a glyph; the queued one is a hollow ring with no text.
  assert.match(markup, /side-run-blocked" role="img" title="[^"]+">!<\/span>/u);
  assert.match(markup, /side-run-queued" role="img" title="[^"]+"><\/span>/u);
});

test("a background run makes that session's archive entry inert and says why", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar
          actions={actions}
          projects={[]}
          recent={[session("s1", "后台运行的会话"), session("s2", "正在看的会话")]}
          resize={sidebarResize()}
          sessionRuns={{ s1: { id: "run-a", status: "running" } }}
          sessionsByProject={{}}
        />,
      );
    });
    const [backgroundMenu] = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-label"] === TEXT.sessionBar.sessionMenu,
    );
    assert.ok(backgroundMenu, "the background row has no menu trigger");
    await act(async () => { backgroundMenu.props.onClick({ clientX: 10, clientY: 10 }); });

    const note = renderer!.root.findAll((node) => node.props.className === "ctx-note");
    assert.equal(note[0]?.children[0], TEXT.errors.archiveBlockedByRun, "the reason is on screen, not only after a 409");
    const entries = renderer!.root.findAllByProps({ role: "menuitem" });
    const archive = entries.find((entry) =>
      entry.findAll((node) => node.type === "span" && node.props.className === "ctx-item-label")
        .some((label) => label.children.includes(TEXT.menu.archive)));
    assert.ok(archive, "the archive entry is missing");
    assert.equal(archive.props.disabled, true, "a background run's archive entry is still pressable");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.fetch = realFetch;
  }
});

test("a session the service still calls untitled reads in the interface language", () => {
  const markup = render({ recent: [session("s1", "Untitled session")] });
  assert.match(markup, /未命名会话/);
  assert.doesNotMatch(markup, /Untitled session/);
});

test("the active session is the only row marked active", () => {
  const markup = render({
    activeSessionId: "s2",
    recent: [session("s1", "结构比对"), session("s2", "文献综述")],
  });
  assert.equal(markup.split('class="side-row side-sub is-active"').length - 1, 1);
});

test("the section labels take a row title's size, not its weight, in the muted colour", () => {
  // 项目 and 会话 are headings over the rows they name, so they are no longer set
  // smaller than those rows: the same 14px a Project or Session title takes. They
  // stay regular rather than bold — the headings are a quiet caption over the
  // list, and the eye should land on the Project and Session names first.
  // Comments are stripped first: a comment line would otherwise be swallowed
  // into the next rule's selector list by the matcher below.
  const css = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  const rule = (selector: string) => {
    // The selector may sit anywhere in a comma list, so match it as a whole
    // selector line and return the block that list opens.
    for (const match of css.matchAll(/^([^{}\n][^{}]*?)\{([^{}]*)\}/gmu)) {
      const selectors = match[1]!.split(",").map((part) => part.trim());
      if (selectors.includes(selector)) return `${match[1]}{${match[2]}}`;
    }
    assert.fail(`${selector} has no rule in design.css`);
  };
  const size = (block: string) => /font-size: ([\d.]+)px;/.exec(block)?.[1];
  const label = rule(".side-label");
  assert.equal(size(label), "14");
  assert.equal(size(label), size(rule(".side-project")));
  assert.equal(size(label), size(rule(".side-session")));
  assert.match(label, /font-weight: 400;/);
  // The colour is the hint token, not a literal: the heading is one of the
  // muted asides whose contrast hint-contrast.test.ts holds at WCAG AA.
  assert.match(label, /color: var\(--text-hint\);/);
  assert.doesNotMatch(label, /color: #[0-9a-f]{3,6};/i);
  // The `+` beside 项目 is the shared 16px / 1.8-stroke glyph, not a text `+`
  // sized by the heading's own type: it has to match 新建会话 and a Project row's
  // `+` (#2213). So the rule no longer sizes a glyph, and the control itself is
  // drawn with the same SVG as the other two add buttons.
  const add = rule(".side-label-row .side-mini-button.is-add");
  assert.doesNotMatch(add, /font-size:|font-weight:/, "the rule no longer sizes a glyph");
  const addMarkup = render({ projects: [project("p1", "Catalyst")] })
    .split("<button")
    .map((chunk) => chunk.split("</button>")[0]!)
    .find((chunk) => chunk.includes("is-add") && chunk.includes(`aria-label="${TEXT.sidebar.newProject}"`));
  assert.ok(addMarkup, "the heading draws its add control");
  assert.match(addMarkup!, /<svg[^>]*height="16"[^>]*width="16"/u, "it is the shared 16x16 glyph");
  assert.match(addMarkup!, /viewBox="0 0 24 24"/u, "with the shared viewBox");
  assert.match(addMarkup!, /stroke-width="1.8"/u, "and the shared stroke");
  assert.match(addMarkup!, /<path d="M12 5v14M5 12h14"/u, "with the same path");
  assert.doesNotMatch(addMarkup!, />\s*\+\s*</u, "not a text plus");
  // 新建项目 waits out of the way until the heading is pointed at, and comes
  // back for the keyboard too: `opacity` keeps it in the tab order, where
  // `display: none` would not.
  assert.match(add, /opacity: 0;/);
  assert.doesNotMatch(add, /display: none;|visibility: hidden;/);
  assert.match(rule(".side-label-row:hover .side-mini-button.is-add"), /opacity: 1;/);
  assert.match(rule(".side-label-row:focus-within .side-mini-button.is-add"), /opacity: 1;/);
  assert.match(rule(".side-label-row .side-mini-button.is-add:focus-visible"), /opacity: 1;/);
});

test("the section headings take a tighter top band without widening the action group", () => {
  // 项目 and 会话 are quiet captions: their top padding was the largest blank
  // above the list and pushed sessions out of the first screen (#2133). The
  // action group above keeps its 2px gap — it must not be widened to mimic the
  // old spacing. Row heights and truncation stay untouched.
  const read = (file: string) =>
    readFileSync(new URL(`../src/styles/${file}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  const ruleIn = (css: string, selector: string) => {
    for (const match of css.matchAll(/^([^{}\n][^{}]*?)\{([^{}]*)\}/gmu)) {
      const selectors = match[1]!.split(",").map((part) => part.trim());
      if (selectors.includes(selector)) return `${match[1]}{${match[2]}}`;
    }
    assert.fail(`${selector} has no rule`);
  };
  const design = read("design.css");
  assert.match(ruleIn(design, ".side-label"), /padding: 16px 12px 8px;/);
  assert.match(ruleIn(design, ".side-label-spaced"), /padding-top: 16px;/);
  assert.match(ruleIn(design, ".side-row"), /min-height: 36px;/);
  assert.match(ruleIn(design, ".side-session"), /height: 36px;/);
  assert.match(design, /\.side-session-name\s*\{[^}]*text-overflow:\s*ellipsis;/u);
  assert.match(design, /\.side-row\.side-sub\.is-active\s*\{[^}]*background:\s*#e8e8e8;/u);
  const actions = read("research-package.css");
  assert.match(ruleIn(actions, ".side-new-split"), /gap:2px;/);
  assert.match(ruleIn(actions, ".side-new-split .side-new"), /margin-top:0;/);
});

test("a row's own actions wait for the pointer, on Project rows and Session rows alike", () => {
  // A Project's 在项目中新建会话 `+` and its `⋯`, and a Session's `⋯`, stand beside
  // the name only while the row is under the pointer or holds keyboard focus —
  // including the row of the open Project and of the active Session.
  // Comments are stripped first: a comment line would otherwise be swallowed
  // into the next rule's selector list by the matcher below.
  const css = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  const rule = (selector: string) => {
    for (const match of css.matchAll(/^([^{}\n][^{}]*?)\{([^{}]*)\}/gmu)) {
      const selectors = match[1]!.split(",").map((part) => part.trim());
      if (selectors.includes(selector)) return `${match[1]}{${match[2]}}`;
    }
    assert.fail(`${selector} has no rule in design.css`);
  };
  const actions = rule(".side-row.side-sub .side-actions");
  assert.match(actions, /opacity: 0;/);
  assert.match(actions, /pointer-events: none;/);
  assert.doesNotMatch(actions, /display: none;|visibility: hidden;/);
  // They float over the row's right end instead of holding width in it, so the
  // name keeps its full width at rest and does not re-truncate on hover.
  assert.match(actions, /position: absolute;/);
  assert.match(rule(".side-row.side-sub:hover .side-actions"), /opacity: 1;/);
  assert.match(rule(".side-row.side-sub:focus-within .side-actions"), /opacity: 1;/);
  assert.match(rule(".side-row.side-project:hover .side-actions"), /opacity: 1;/);
  assert.match(rule(".side-row.side-project:focus-within .side-actions"), /opacity: 1;/);
  // Neither the open Project nor the active Session keeps its controls out.
  assert.doesNotMatch(css, /\.side-project\.is-active[^{]*\.side-actions/);
  assert.doesNotMatch(css, /\.side-sub\.is-active[^{]*\.side-actions/);
  // The strip floats over the last 50px of a Project's name, so the same reveal
  // that shows it masks that band out: the name must not be read through two
  // transparent buttons. A mask moves no glyph, so the name does not
  // re-truncate on hover the way a wider `padding-right` would.
  for (const selector of [
    ".side-row.side-project:hover .side-project-toggle .label",
    ".side-row.side-project:focus-within .side-project-toggle .label",
  ]) {
    const mask = rule(selector);
    assert.match(mask, /mask-image: linear-gradient\(to right/u);
    assert.match(mask, /transparent calc\(100% - 50px\)/u);
  }
});

test("a device that cannot hover is shown the row controls without one", () => {
  // A touch screen has no pointer to wait for, so the controls a reader there
  // could never summon are simply shown: the first tap then lands on the
  // control it can see rather than only on the row underneath it.
  // Comments are stripped first: a comment line would otherwise be swallowed
  // into the next rule's selector list by the matcher below.
  const css = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  const media = /@media \(hover: none\) \{([\s\S]*?)\n\}/u.exec(css);
  assert.ok(media, "design.css has no no-hover fallback");
  const block = media[1]!;
  for (const selector of [
    ".side-label-row .side-mini-button.is-add",
    ".side-row.side-project .side-actions",
    ".side-row.side-sub .side-actions",
  ]) {
    assert.ok(block.includes(selector), `${selector} is not shown without a hover`);
  }
  assert.match(block, /opacity: 1;/u);
  assert.match(block, /pointer-events: auto;/u);

  // Showing the controls is only half of it: the room that keeps them off the
  // text is made under `:hover`/`:focus-within`, which no device without a
  // pointer ever reaches. Without the same room here, a long Project name is
  // painted under the `+` and `⋯`, and a Session's clock under its `⋯`, on
  // exactly the devices that cannot move them out of the way — so the media
  // branch carries both compensations itself.
  assert.ok(
    block.includes(".side-row.side-project .side-project-toggle .label"),
    "the no-hover branch shows a Project's strip over a name it does not fade",
  );
  assert.match(block, /mask-image: linear-gradient\(to right, #000 calc\(100% - 60px\), transparent calc\(100% - 50px\)\)/u);
  assert.match(
    block,
    /\.side-row\.side-sub \{\n\s*padding-right: 46px;/u,
    "the Session row keeps its own 12px plus the 34px the `⋯` needs, so the clock ends before the strip",
  );
});

test("a project's name is its own fold control, with no chevron beside it", () => {
  // The fold is the name: `aria-expanded` on the name's button says whether the
  // Project's sessions are showing, and pressing the name folds or unfolds
  // them. A `^`/`v` glyph beside it would say the same thing a second time.
  const markup = render({ projects: [project("p1", "脓毒症研究")], sessionsByProject: { p1: [session("s1", "文献综述", undefined, "p1")] } });
  assert.match(markup, /<button aria-expanded="true" class="side-project-toggle"/);
  assert.doesNotMatch(markup, /class="chev"/);
});

test("pressing a project's name folds and unfolds its sessions, and aria-expanded follows", async () => {
  // The name is a real `<button type="button">`, so Enter and Space activate it
  // the way the browser activates any button — the test presses the handler the
  // browser presses, and reads whether the sessions and the state move with it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar
          actions={actions}
          projects={[project("p1", "脓毒症研究")]}
          recent={[]}
          resize={sidebarResize()}
          sessionsByProject={{ p1: [session("s1", "文献综述", undefined, "p1")] }}
        />,
      );
    });
    const fold = () => {
      const button = renderer!.root.findAllByType("button").find((node) => node.props.className === "side-project-toggle");
      assert.ok(button, "the project name is not a button");
      assert.equal(button.props.type, "button");
      return button;
    };
    const drawn = () => JSON.stringify(renderer!.toJSON());
    assert.equal(fold().props["aria-expanded"], true);
    assert.ok(drawn().includes("文献综述"), "the open Project does not list its session");
    await act(async () => { fold().props.onClick(); });
    assert.equal(fold().props["aria-expanded"], false);
    assert.ok(!drawn().includes("文献综述"), "the folded Project still lists its session");
    await act(async () => { fold().props.onClick(); });
    assert.equal(fold().props["aria-expanded"], true);
    assert.ok(drawn().includes("文献综述"), "the Project did not unfold");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.fetch = realFetch;
  }
});

test("信息反馈 opens a two-item menu whose rows pick the dialog's view", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar actions={actions} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} />,
      );
    });
    const entry = () => renderer!.root.findAllByType("button")
      .find((node) => node.props.className === "side-feedback");
    assert.ok(entry(), "the sidebar lost its feedback entry");
    assert.equal(entry()!.props["aria-label"], "信息反馈");
    assert.equal(entry()!.props["aria-haspopup"], "menu");

    const clickEntry = async () => {
      await act(async () => {
        entry()!.props.onClick({
          currentTarget: { getBoundingClientRect: () => ({ left: 24, top: 640, width: 96, height: 32 }) },
        });
      });
    };
    await clickEntry();
    assert.equal(entry()!.props["aria-expanded"], true, "the entry does not report its menu as open");
    const menuNode = renderer!.root.findAllByProps({ className: "ctx-menu feedback-menu" })[0]!;
    assert.equal(menuNode.props.style.width, 96, "the panel does not share the entry's width");
    assert.equal(menuNode.props.style.minWidth, 0);
    const items = () => renderer!.root.findAllByProps({ role: "menuitem" });
    assert.equal(items().length, 2, "the menu does not offer exactly two rows");
    assert.ok(JSON.stringify(renderer!.toJSON()).includes("填写反馈"));
    assert.ok(JSON.stringify(renderer!.toJSON()).includes("我的反馈"));

    await act(async () => { items()[1]!.props.onClick(); });
    assert.equal(takeFeedbackTab(), "history", "我的反馈 did not open the history view");

    await clickEntry();
    await act(async () => { items()[0]!.props.onClick(); });
    assert.equal(takeFeedbackTab(), "compose", "填写反馈 did not open the compose view");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.fetch = realFetch;
  }
});

test("ArrowDown and ArrowUp open the feedback menu at the first or last entry", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar actions={actions} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} />,
      );
    });
    const entry = () => renderer!.root.findAllByType("button")
      .find((node) => node.props.className === "side-feedback");
    const press = async (key: string) => {
      let prevented = 0;
      const trigger = { getBoundingClientRect: () => ({ left: 24, top: 640, width: 96, height: 32 }) };
      await act(async () => {
        entry()!.props.onKeyDown({
          currentTarget: trigger,
          key,
          preventDefault() { prevented += 1; },
        });
      });
      return prevented;
    };
    const currentMenu = () => renderer!.root.findByType(RowMenu).props.menu;

    assert.equal(await press("ArrowDown"), 1);
    assert.equal(currentMenu().keyboard, true);
    assert.equal(currentMenu().initialFocus, "first");
    assert.equal(currentMenu().width, 96);

    assert.equal(await press("ArrowUp"), 1);
    assert.equal(currentMenu().initialFocus, "last");

    assert.equal(await press("End"), 1);
    assert.equal(currentMenu().initialFocus, "last");

    assert.equal(await press("Home"), 1);
    assert.equal(currentMenu().initialFocus, "first");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.fetch = realFetch;
  }
});

test("a keyboard feedback menu focuses, cycles entries, and Escape returns focus to the trigger", async () => {
  let active: { focus(): void } | undefined;
  const focused: string[] = [];
  const entries: Array<{ focus(): void }> = [];
  for (const name of ["compose", "history"]) {
    const entry = { focus() { active = entry; focused.push(name); } };
    entries.push(entry);
  }
  const anchor = { focus() { focused.push("trigger"); } };
  const rootNode = {
    getBoundingClientRect: () => ({ bottom: 73, height: 73, left: 0, right: 96, top: 0, width: 96 }),
    querySelectorAll: () => entries,
    style: {} as CSSStyleDeclaration,
  };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const menu = (initialFocus?: "first" | "last") => ({
    above: true,
    anchor: anchor as unknown as HTMLElement,
    className: "feedback-menu",
    initialFocus,
    items: [
      { label: "填写反馈", onSelect: () => {} },
      { label: "我的反馈", onSelect: () => {} },
    ],
    keyboard: true,
    width: 96,
    x: 20,
    y: 20,
  });
  const mountOptions = {
    createNodeMock: (node: { props: { className?: string } }) =>
      node.props.className === "ctx-menu feedback-menu" ? rootNode : undefined,
  };
  let view: ReactTestRenderer | undefined;
  let lastView: ReactTestRenderer | undefined;
  let closed = 0;
  try {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { innerHeight: 800, innerWidth: 1200 },
    });
    await act(async () => {
      view = create(<RowMenu menu={menu()} onClose={() => { closed += 1; }} />, mountOptions);
    });
    assert.deepEqual(focused, ["compose"], "the first entry does not take focus on open");

    await act(async () => {
      lastView = create(<RowMenu menu={menu("last")} onClose={() => {}} />, mountOptions);
    });
    assert.deepEqual(focused, ["compose", "history"], "initialFocus=last does not focus the last entry");
    await act(async () => lastView!.unmount());
    active = entries[0];

    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        get activeElement() { return active; },
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const panel = () => view!.root.findAllByProps({ role: "menu" })[0]!;
    const press = async (key: string) => {
      let prevented = 0;
      let stopped = 0;
      await act(async () => {
        panel().props.onKeyDown({
          key,
          preventDefault() { prevented += 1; },
          stopPropagation() { stopped += 1; },
        });
      });
      return { prevented, stopped };
    };

    await press("ArrowDown");
    assert.equal(active, entries[1], "ArrowDown did not move to the second entry");
    await press("ArrowDown");
    assert.equal(active, entries[0], "ArrowDown did not wrap to the first entry");
    await press("ArrowUp");
    assert.equal(active, entries[1], "ArrowUp did not wrap to the last entry");
    await press("Home");
    assert.equal(active, entries[0], "Home did not move to the first entry");
    await press("End");
    assert.equal(active, entries[1], "End did not move to the last entry");
    const escape = await press("Escape");
    assert.equal(escape.prevented, 1);
    assert.equal(escape.stopped, 1);
    assert.equal(closed, 1, "Escape did not close the menu");
    assert.equal(focused.at(-1), "trigger", "Escape did not return focus to the trigger");
  } finally {
    if (lastView) await act(async () => lastView!.unmount());
    if (view) await act(async () => view!.unmount());
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete (globalThis as { window?: unknown }).window;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else delete (globalThis as { document?: unknown }).document;
  }
});

test("the project the open session belongs to is the only fold marked active", () => {
  const markup = render({
    activeProjectId: "p2",
    projects: [project("p1", "脓毒症研究"), project("p2", "文献综述")],
  });
  assert.equal(markup.split("side-project is-open is-active").length - 1, 1);
});

test("the active project is an edge mark, so the selected session stays the only filled row", () => {
  const css = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "");
  // #2166: both rows used to paint a fill. The Project keeps a 2px edge so a
  // folded Project still says which one holds the open conversation; the
  // Session row is the one surface with a fill.
  assert.match(css, /\.side-row\.side-project\.is-active\s*\{[^}]*background:\s*transparent;/u);
  assert.match(css, /\.side-row\.side-project\.is-active::before\s*\{[^}]*width:\s*2px;[^}]*background:\s*#191919;/u);
  assert.match(css, /\.side-row\.side-sub\.is-active\s*\{[^}]*background:\s*#e8e8e8;/u);
  // Hover has to stay visible on the active fold even though the transparent
  // rest state outranks the shared `.side-row:hover` rule.
  assert.match(css, /\.side-row\.side-project\.is-active:hover\s*\{[^}]*background:\s*rgba\(25, 25, 25, 0\.04\);/u);
  // The spinner is the one animated mark; reduced motion keeps a static one.
  assert.match(css, /\.side-run-blocked\s*\{[^}]*background:\s*#b45309;/u);
  assert.match(css, /\.side-run-queued\s*\{[^}]*border:\s*1\.5px solid/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.side-spinner\s*\{[\s\S]*?animation:\s*none;/u);
});

test("the project add control stays a 16px plus beside the designed new-session icon", () => {
  // It used to be a text `+` sized by font-size, which paints ~10px of ink
  // beside the 16px stroked icon and read a size smaller (#1708).
  const markup = render({ projects: [project("p1", "Catalyst")] });

  const newTask = /<button class="side-new"[^>]*>(.*?)<span>/u.exec(markup);
  assert.ok(newTask, "the new-session button renders");
  assert.match(newTask![1]!, /<img[^>]*src="[^"]*new-session\.svg"/u, "New session uses the supplied design asset");

  // The label row has its own `is-add` (新projects); the one that belongs to a
  // project names it in its aria-label, so select by that, not by class.
  const add = markup
    .split("<button")
    .map((chunk) => chunk.split("</button>")[0]!)
    .find((chunk) => chunk.includes("is-add") && chunk.includes("Catalyst"));
  assert.ok(add, "the project row draws its add control");
  assert.match(add!, /<svg[^>]*height="16"[^>]*width="16"/u, "and it is the same 16x16 glyph");
  assert.match(add!, /<path d="M12 5v14M5 12h14"/u, "with the same path");
  assert.doesNotMatch(add!, />\s*\+\s*</u, "not a text plus");

  // The control keeps its accessible name and its tooltip. Both are asserted on
  // this chunk, not on the whole markup: the label row's 新建项目 button carries
  // the same `side-mini-button is-add` class and its own title, and it appears
  // earlier in the DOM, so a document-wide match would pass without reading the
  // control this case is about (review F1 on #1721).
  assert.match(add!, /aria-label="[^"]*Catalyst[^"]*"/u, "the aria-label still names the project");
  assert.match(add!, /title="[^"]*Catalyst[^"]*"/u, "and it keeps its title");

  // The text sizes that existed only for the glyph are gone from the sheets.
  const shell = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  const design = readFileSync(new URL("../src/styles/design.css", import.meta.url), "utf8");
  assert.doesNotMatch(shell, /\.side-mini-button\.is-add\s*\{\s*font-size/u, "shell.css no longer sizes a glyph");
  assert.doesNotMatch(design, /\.side-mini-button\.is-add\s*\{\s*font-size:\s*17px/u, "design.css no longer sizes a glyph");
});

test("the advertised shortcut follows the platform, and both keys really open the search", () => {
  // The label is the only place the shortcut is written down, so the platform it
  // names has to be the platform the reader is on.
  assert.equal(searchShortcutLabel("MacIntel"), "⌘K");
  assert.equal(searchShortcutLabel("Win32"), "Ctrl+K");
  assert.equal(searchShortcutLabel("Linux x86_64"), "Ctrl+K");
  assert.equal(searchShortcutLabel(undefined), "Ctrl+K");
  // The listener is unchanged: either modifier opens the dialog, which is why
  // naming only one of them is not a lie.
  const source = readFileSync(new URL("../src/views/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(source, /event\.metaKey \|\| event\.ctrlKey/u, "Meta+K still works next to Ctrl+K");
});

test("the splitter states the bounds it moves between", () => {
  // The separator is the only control that changes the column's width, so its
  // accessible values have to describe the same range the drag enforces.
  const markup = render({ resize: sidebarResize({ width: 360 }) });
  assert.match(markup, /class="sidebar-splitter"/u);
  assert.match(markup, /role="separator"/u);
  assert.match(markup, /aria-orientation="vertical"/u);
  assert.match(markup, /aria-valuemin="240"/u);
  assert.match(markup, /aria-valuemax="480"/u);
  assert.match(markup, /aria-valuenow="360"/u);
  assert.match(markup, /aria-label="调整任务列表宽度"/u);
});

test("the splitter's keys ask for the width they name", async () => {
  const calls: string[] = [];
  const resize = sidebarResize({
    jumpTo: (width) => calls.push(`jump:${width}`),
    nudge: (delta) => calls.push(`nudge:${delta}`),
    reset: () => calls.push("reset"),
  });
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <Sidebar actions={actions} projects={[]} recent={[]} resize={resize} sessionsByProject={{}} />,
      );
    });
    const splitter = renderer!.root.findAll(
      (node) => (node.props as { className?: string }).className === "sidebar-splitter",
    )[0];
    assert.ok(splitter, "the splitter is not rendered");
    const press = (key: string, shiftKey = false) => {
      splitter.props.onKeyDown({ key, preventDefault() {}, shiftKey });
    };
    press("ArrowRight");
    press("ArrowLeft");
    press("ArrowRight", true);
    press("Home");
    press("End");
    press("Enter");
    splitter.props.onDoubleClick();
    assert.deepEqual(calls, [
      "nudge:16", "nudge:-16", "nudge:64", "jump:240", "jump:480", "reset", "reset",
    ]);
  } finally {
    await act(async () => { renderer?.unmount(); });
  }
});
