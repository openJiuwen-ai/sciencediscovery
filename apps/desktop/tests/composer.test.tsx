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
// Classic JSX runtime under tsx, so React has to be in scope here.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { Attachment } from "../src/app/attachments.js";
import type { ComposerDraft } from "../src/app/draft-store.js";
import { CREDITS_PROVIDER_NAME } from "../src/auth/credits-model.js";
import { setLanguage, TEXT } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { Composer, ExpertFlyout, ModelMenu, PermissionFlyout, SessionSettingsMenu } from "../src/views/Composer.js";
import { filterExperts } from "../src/views/expert-catalog.js";
import { modelBrand } from "../src/views/model-brand.js";
import { modelLabel } from "../src/views/provider-name.js";
import { baseRules, declaration, resolve, stylesheet } from "./support/css-contrast.js";
import { act, create } from "./support/dom-renderer.js";

/** The dropdown only exists while open, and a static render never runs effects,
 *  so these cover the closed state: the triggers themselves. */
function render(
  running = false,
  options: {
    activeProjectId?: string;
    attachments?: Attachment[];
    blocked?: string;
    landing?: boolean;
    limit?: string;
    projectName?: string;
    projects?: { id: string; name: string }[];
    seededCommand?: { command: string; nonce: number; owner: string; text: string };
    surfaceKey?: string;
    tag?: { kind: "research" | "experiment" | "analysis"; label: string };
    uploading?: boolean;
    modelName?: string;
    approvalMode?: "ask_for_dangerous" | "always_allow" | "auto";
    selectedModelId?: string | null;
    sessionId?: string;
    unavailableModel?: boolean;
    readOnlyReason?: string;
    jwBlocked?: string;
    withClient?: boolean;
  } = {},
): string {
  return renderToStaticMarkup(
    <Composer
      activeProjectId={options.activeProjectId}
      approvalMode={options.approvalMode}
      attachBlocked={options.blocked}
      attachLimit={options.limit}
      attachments={options.attachments ?? []}
      client={options.withClient ? ({ request: async () => [] } as never) : undefined}
      landing={options.landing}
      models={[{ id: "m1", name: options.modelName ?? "测试模型" } as never]}
      onApprovalMode={() => {}}
      onClearAttachments={() => {}}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      onUpload={() => {}}
      jwBlocked={options.jwBlocked}
      projectName={options.projectName}
      readOnlyReason={options.readOnlyReason}
      projects={(options.projects ?? []) as never}
      running={running}
      seededCommand={options.seededCommand}
      sessionId={options.sessionId}
      surfaceKey={options.surfaceKey}
      selectedModelId={options.selectedModelId === null ? undefined : options.selectedModelId ?? "m1"}
      unavailableModel={options.unavailableModel}
      tag={options.tag === undefined ? undefined : { ...options.tag, onClear: () => {} }}
      uploading={options.uploading ?? false}
    />,
  );
}

/** A mounted composer with the minimum the handler tests need; individual
 *  cases override the parts they are about. */
function composerElement(overrides: Partial<React.ComponentProps<typeof Composer>> = {}) {
  return (
    <Composer
      attachments={[]}
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onClearAttachments={() => {}}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      running={false}
      selectedModelId="m1"
      surfaceKey="s1"
      uploading={false}
      {...overrides}
    />
  );
}

/** The part of a paste event the handler reads: the clipboard entries and the
 *  plain text beside them, plus whether the browser's own paste was stopped. */
function pasteEvent(items: unknown[], text: string) {
  const event = {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
      items,
    },
    preventDefault: () => { event.prevented += 1; },
    prevented: 0,
  };
  return event;
}

function imageItem(name: string, type = "image/png") {
  return { getAsFile: () => new File(["x"], name, { type }), kind: "file", type };
}

/** 会话设置's rows are rendered directly, since the menu they belong to is
 *  only mounted while open. */
function settingsMenu(evolve = false, ideaTree = false, onIdeaTree?: (draft: string) => void): string {
  return renderToStaticMarkup(
    <SessionSettingsMenu
      onClose={() => {}}
      onEvolve={evolve ? () => {} : undefined}
      onIdeaTree={ideaTree ? (onIdeaTree ?? (() => {})) : undefined}
    />,
  );
}

test("the composer offers the model pill, upload and session settings", () => {
  const markup = render();
  assert.match(markup, /class="composer-model-pill"/);
  assert.match(markup, /aria-label="上传文件"/);
  assert.match(markup, /aria-label="会话设置"/);
  // The footer selector is the only door to the mode (#1204) now that 会话设置
  // no longer lists it; the retired pilot class must not come back.
  assert.doesNotMatch(markup, /composer-permission-pill/);
  assert.doesNotMatch(markup, /class="composer-options"/);
  const longName = "Desktop configuration 长模型名称 85fedd8a-9420-47f7-9790-1ece4fd4cfa4";
  for (const landing of [false, true]) {
    const longMarkup = render(false, { modelName: longName, landing });
    assert.ok(longMarkup.includes(`class="model-name" title="${longName}">${longName}</span>`),
      "Truncation is visual only: the selected model keeps its complete text and tooltip");
  }
});

test("the composer keeps the upload plus and adds its own 添加上下文 trigger beside it", () => {
  const markup = render();
  assert.match(markup, /aria-label="上传文件"/u);
  assert.match(markup, /class="composer-plus composer-context"/u);
  assert.match(markup, /aria-label="添加上下文"/u);
  assert.match(markup, /aria-expanded="false"/u);
  setLanguage("en");
  try {
    const english = renderToStaticMarkup(composerElement());
    assert.match(english, /aria-label="Upload files"/u);
    assert.match(english, /aria-label="Add context"/u);
    assert.doesNotMatch(english, /添加上下文/u);
  } finally {
    setLanguage("zh-CN");
  }
});

test("local context references draw chips above the input and leave no tray when empty", () => {
  const reference = {
    id: "/tmp/project/data.csv",
    kind: "local_path" as const,
    label: "data.csv",
    path: "/tmp/project/data.csv",
    pathKind: "file" as const,
  };
  const markup = renderToStaticMarkup(composerElement({ contextReferences: [reference] }));
  assert.ok(markup.indexOf("context-tray") < markup.indexOf("composer-input"));
  assert.match(markup, /context-chip-name">data\.csv</u);
  assert.match(markup, /aria-label="移除 data\.csv"/u);
  assert.match(markup, /aria-label="在系统文件管理器中打开 data\.csv"/u);
  const empty = renderToStaticMarkup(composerElement({ contextReferences: [] }));
  assert.doesNotMatch(empty, /context-tray/u);
  assert.doesNotMatch(empty, /context-chip/u);
});

test("the plus uploads and states the per-file ceiling in its tooltip", () => {
  const markup = render(false, { limit: "1 GiB" });
  assert.match(markup, /单个文件最大 1 GiB/);
});

test("a blocked upload disables the plus and gives the reason on it", () => {
  const markup = render(false, { blocked: "这个会话已经归档，不能再写入。取消归档后才能上传。" });
  assert.match(
    markup,
    /<button[^>]*disabled=""[^>]*title="这个会话已经归档，不能再写入。取消归档后才能上传。"/,
  );
});

test("an upload in flight replaces the plus with a spinner rather than allowing a second", () => {
  const markup = render(false, { uploading: true });
  assert.match(markup, /<button[^>]*aria-label="上传文件"[^>]*disabled=""/);
  assert.match(markup, /class="spinner"/);
});

test("the files the turn carries sit above the input, and an empty tray takes no room", () => {
  const attachment: Attachment = {
    file: new File(["x"], "报告.pdf"),
    id: "a",
    name: "报告.pdf",
    size: 16896,
    status: "uploaded",
  };
  const markup = render(false, { attachments: [attachment] });
  // Above the input, inside the composer's own box: that is what makes the tray
  // read as part of what the turn will carry rather than as a list beside it.
  assert.match(markup, /class="composer has-attachments"/u);
  assert.ok(markup.indexOf("attach-tray") < markup.indexOf("composer-input"));
  assert.match(markup, /class="attach-name">报告\.pdf</u);
  // Nothing chosen: no tray, and no height reserved for one.
  const empty = render(false);
  assert.doesNotMatch(empty, /attach-tray/u);
  assert.match(empty, /class="composer"/u);
});

test("会话设置 carries 专家 and leaves 权限模式 to the footer control", () => {
  const markup = settingsMenu();
  assert.match(markup, />专家</);
  assert.match(markup, />无</);
  // The mode has its own control beside these settings (#1204); the row here was
  // the same two choices behind a second door.
  assert.doesNotMatch(markup, /权限模式/);
  assert.doesNotMatch(markup, /询问|完全访问/);
  assert.doesNotMatch(markup, /编辑外部文件和使用互联网时始终询问/);
  // The row that is left opens a panel; it is not a dead end.
  assert.match(markup, /aria-haspopup="true"/);
  assert.match(markup, /为此对话绑定一位个人专家。/);
});

test("会话设置 carries the way into program evolution above its own settings", () => {
  const markup = settingsMenu(true);
  assert.match(markup, />程序演进实验</);
  // It is an action, not a setting: it has no current value and no flyout.
  assert.ok(markup.indexOf("程序演进实验") < markup.indexOf("专家"));
  assert.doesNotMatch(markup, /aria-haspopup="true"[\s\S]*?程序演进实验/);

  // Without somewhere to go — a static render — the row is not drawn.
  assert.doesNotMatch(settingsMenu(), /程序演进实验/);
});

test("会话设置 carries the idea-tree entry under 程序演进实验", () => {
  const markup = settingsMenu(true, true);
  assert.match(markup, />研究思路树</);
  // It sits below the evolve entry and above the expert row, the order the
  // handoff gives the menu.
  assert.ok(markup.indexOf("程序演进实验") < markup.indexOf("研究思路树"));
  assert.ok(markup.indexOf("研究思路树") < markup.indexOf(">专家<"));
  // A settings menu that cannot open the card does not offer the row.
  assert.doesNotMatch(settingsMenu(true), /研究思路树/);
});

test("会话设置 can ask for a review now, and the same row stops one under way", async () => {
  const calls: string[] = [];
  const menu = (runningReview: boolean, reviewerEnabled = true) => (
    <SessionSettingsMenu
      automaticReviewEnabled={false}
      onApprovalMode={() => {}}
      onClose={() => {}}
      onRunReview={() => { calls.push("run"); }}
      onStopReview={() => { calls.push("stop"); }}
      reviewerEnabled={reviewerEnabled}
      reviewerRunning={runningReview}
      running={false}
    />
  );

  // 自动审阅 is off, and the row is still there: one decides whether a review
  // happens by itself, the other is the reader asking for one.
  const idle = renderToStaticMarkup(menu(false));
  assert.match(idle, />立即审查</u);
  assert.doesNotMatch(idle, />停止审查</u);

  const busy = renderToStaticMarkup(menu(true));
  assert.match(busy, />停止审查</u);
  assert.doesNotMatch(busy, />立即审查</u);

  // A row with nowhere to go is not drawn, as with 程序演进实验 above.
  assert.doesNotMatch(settingsMenu(), /立即审查/u);

  const row = (view: ReturnType<typeof create>) =>
    view.root.findAllByType("span").find((node) => node.props.className === "session-menu-label"
      && (node.props.children === "立即审查" || node.props.children === "停止审查"))?.parent;

  let view;
  await act(async () => { view = create(menu(true)); });
  try {
    const stop = row(view);
    assert.ok(stop);
    await act(async () => { (stop.props.onClick as () => void)(); });
    assert.deepEqual(calls, ["stop"]);
    // The master switch being off leaves a row that cannot do anything, so it
    // says so rather than accepting a click the server would ignore.
    await act(async () => { view.update(menu(false, false)); });
    const off = row(view);
    assert.ok(off);
    assert.equal(off.props.disabled, true);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("without a Session there is nothing to review, so the reviewer rows are not drawn", () => {
  const markup = renderToStaticMarkup(
    <SessionSettingsMenu
      automaticReviewEnabled={undefined}
      onApprovalMode={() => {}}
      onClose={() => {}}
      running={false}
    />,
  );
  // The welcome and draft composers pass no handlers, and rows that would
  // return early are not offered.
  assert.doesNotMatch(markup, /自动审阅|审查档位|立即审查|停止审查/u);
});

test("审查档位 stays open while automatic review is off, because 立即审查 reads it", () => {
  const menu = (reviewerEnabled: boolean) => renderToStaticMarkup(
    <SessionSettingsMenu
      automaticReviewEnabled={false}
      onApprovalMode={() => {}}
      onClose={() => {}}
      onReviewLevel={() => {}}
      onRunReview={() => {}}
      reviewerEnabled={reviewerEnabled}
      reviewLevel="quick"
      running={false}
    />,
  );
  // The markup of the whole row, up to the label: a `disabled` attribute there
  // is what takes the choice away.
  const levelRow = (markup: string) => {
    const label = markup.indexOf(">审查档位<");
    return markup.slice(markup.lastIndexOf("<button", label), label);
  };

  // Automatic review off: the row still chooses what a manual run will do.
  const available = menu(true);
  assert.doesNotMatch(levelRow(available), /disabled/u);
  assert.match(available, /title="自动审阅已关闭；立即审查仍会使用这个档位。"/u);
  // The master switch off: nothing can run at all, so the row says so.
  assert.match(levelRow(menu(false)), /disabled=""/u);
});

test("a permission option says on screen what it allows", () => {
  const markup = renderToStaticMarkup(
    <PermissionFlyout mode="ask_for_dangerous" onApprovalMode={() => {}} onClose={() => {}} />,
  );
  // Both consequences are text in the row. They were `title`s, which only a
  // mouse reaches, and this is the one switch that widens the session's reach.
  assert.match(markup, /class="session-flyout-desc" id="session-permission-ask-desc">编辑外部文件和使用互联网时始终询问/u);
  assert.match(markup, /class="session-flyout-desc" id="session-permission-auto-desc">只读操作直接执行，其余仍会询问/u);
  assert.match(markup, /class="session-flyout-desc" id="session-permission-full-desc">可不受限制地访问互联网和您电脑上的任何文件/u);
  assert.doesNotMatch(markup, /title=/);
  // The name is the option; the sentence is its description, not part of it.
  assert.match(markup, /aria-label="请求批准"/);
  assert.match(markup, /aria-describedby="session-permission-ask-desc"/);
  assert.match(markup, /aria-describedby="session-permission-auto-desc"/);
  assert.match(markup, /aria-describedby="session-permission-full-desc"/);
  assert.match(markup, /aria-label="自动审批"/);
  // The mode in force is the one marked.
  assert.equal(markup.split("is-selected").length - 1, 1);
  // Idle: no running-turn note, so the flyout is not longer than its choices.
  assert.doesNotMatch(markup, /session-flyout-note/u);
});

test("opening the mode switch mid-run says when the change lands", () => {
  const markup = renderToStaticMarkup(
    <PermissionFlyout mode="ask_for_dangerous" onApprovalMode={() => {}} onClose={() => {}} running />,
  );
  // The note promises exactly what the server does: the switch stops the
  // session's kernels and shell sessions, and only a request the new policy
  // covers is settled.
  assert.match(
    markup,
    /class="session-flyout-note">本轮仍在运行：切换影响后续工具调用，并会停掉本会话的科研内核与 Shell 会话（其中的内存状态会丢失；正在执行的工具会先跑完，切换随后生效）；仅结算新策略覆盖的批准；只放行当前请求请用「仅允许一次」。/u,
  );
});

test("the mid-run note is English in the English interface", () => {
  // The note is a sentence, not a key: the English interface has to get the
  // copy from en.ts. The language is module state, so the test puts it back for
  // whatever runs next.
  setLanguage("en");
  try {
    const markup = renderToStaticMarkup(
      <PermissionFlyout mode="ask_for_dangerous" onApprovalMode={() => {}} onClose={() => {}} running />,
    );
    // React escapes the apostrophes in "session's" as &#x27;, so the sentence is
    // compared in the form it reaches the document.
    const expected = EN.composer.permissionRunningHint.replace(/'/gu, "&#x27;");
    assert.ok(
      markup.includes(`class="session-flyout-note">${expected}<`),
      "the English flyout note is the English sentence from en.ts",
    );
    assert.doesNotMatch(markup, /本轮仍在运行/u, "the English interface does not print the Chinese note");
  } finally {
    setLanguage("zh-CN");
  }
});

/** Two experts, enough to tell a catalog from a list of fixed choices. */
const EXPERTS = [
  { description: "Writes and runs code", id: "e1", name: "code-engineer" },
  { description: "Searches the literature", id: "e2", name: "literature-searcher" },
] as never[];

test("专家's flyout lists the experts with what each one does", () => {
  const markup = renderToStaticMarkup(
    <ExpertFlyout
      loading={false}
      onClose={() => {}}
      onSelect={() => {}}
      selectedId="e2"
      specialists={EXPERTS}
    />,
  );
  assert.match(markup, /请输入关键字搜索/);
  for (const expert of EXPERTS as unknown as { description: string; name: string }[]) {
    assert.match(markup, new RegExp(expert.name));
    assert.match(markup, new RegExp(expert.description));
  }
  // 无 stays the way to unbind, and stays at the top of the list. Creating an
  // expert is 设置's job now, so the flyout is only ever a choice.
  assert.match(markup, /class="expert-mark is-none"/);
  assert.ok(markup.indexOf("expert-mark is-none") < markup.indexOf("code-engineer"));
  assert.doesNotMatch(markup, /新建…/);
  // Exactly the bound expert is marked, and it is the one identified to AT.
  const selected = markup.match(/aria-current="true"[^>]*>[\s\S]*?class="expert-name">([^<]+)</g) ?? [];
  assert.equal(selected.length, 1);
  assert.match(selected[0] ?? "", /literature-searcher/);
});

test("the 专家 row names the bound expert rather than saying 无", () => {
  const markup = renderToStaticMarkup(
    <SessionSettingsMenu
      experts={EXPERTS}
      onClose={() => {}}
      selectedSpecialistId="e2"
    />,
  );
  assert.match(markup, />literature-searcher</);
  assert.doesNotMatch(markup, />无</);
});

test("a disabled bound expert stays named with a truthful session hint", () => {
  const expert = { description: "Searches the literature", id: "e2", name: "literature-searcher", enabled: false } as never;
  const markup = renderToStaticMarkup(<SessionSettingsMenu experts={[expert]} onClose={() => {}} selectedSpecialistId="e2" />);
  assert.ok(markup.includes(`literature-searcher · ${TEXT.composer.expertsDisabled}`));
  assert.ok(markup.includes(TEXT.composer.boundExpertDisabledHint));
  assert.doesNotMatch(markup, />无</);
  const flyout = renderToStaticMarkup(<ExpertFlyout loading={false} onClose={() => {}} onSelect={() => {}} selectedId="e2" specialists={[expert]} />);
  assert.match(flyout, /aria-current="true"[^>]*disabled=""/);
  assert.ok(flyout.includes(`literature-searcher · ${TEXT.composer.expertsDisabled}`));
});

test("a binding whose row the catalog cannot show is never drawn as 无", () => {
  // The catalog is still loading, or the row was just disabled and the read has
  // not landed: the Session holds an id, so the row must say it is bound (and
  // unavailable), not that it is unbound. This is the shape the Windows run
  // reported after a reload (#binding-visibility).
  const markup = renderToStaticMarkup(
    <SessionSettingsMenu experts={[]} onClose={() => {}} selectedSpecialistId="e2" />,
  );
  assert.doesNotMatch(markup, />无</);
  assert.ok(markup.includes(TEXT.composer.expertsBoundUnavailable));
  assert.ok(markup.includes(TEXT.composer.boundExpertUnavailableHint));
  // No hint is attached to the unbound case: the row is not claiming a binding
  // was lost, it is saying the existing one cannot be read.
  assert.doesNotMatch(markup, /为此对话绑定一位个人专家。/);
});

test("an unbound session still says 无 with the invitation hint", () => {
  const markup = renderToStaticMarkup(<SessionSettingsMenu experts={EXPERTS} onClose={() => {}} />);
  assert.match(markup, />无</);
  assert.ok(markup.includes(TEXT.composer.expertsHint));
  assert.ok(!markup.includes(TEXT.composer.expertsBoundUnavailable));
});

test("the search matches names, not words inside a description", () => {
  const experts = [
    { description: "Screens candidates", id: "a", name: "assessment-screener" },
    { description: "Feasibility analysis", id: "b", name: "creative-material-design" },
    { description: "Synthesizes assessment results", id: "c", name: "insight-aggregator" },
  ] as never[];
  // "as" appears in "feasibility" and "assessment"; only the name decides.
  assert.deepEqual(filterExperts(experts, "as").map((row) => row.id), ["a"]);
  // A substring of the name works anywhere, and case does not matter.
  assert.deepEqual(filterExperts(experts, " MATERIAL ").map((row) => row.id), ["b"]);
  assert.equal(filterExperts(experts, "").length, 3);
});

test("an empty catalog says so instead of showing a blank card", () => {
  const markup = renderToStaticMarkup(
    <ExpertFlyout
      loading={false}
      onClose={() => {}}
      onSelect={() => {}}
      specialists={[]}
    />,
  );
  assert.match(markup, /没有匹配的专家。/);
});

test("the 专家 row is named by its label and value, and its hint is attached", () => {
  const markup = settingsMenu();
  // No aria-label: the name comes from the row's own text, so 无 is read out
  // with 专家 instead of being hidden behind a bare label.
  assert.doesNotMatch(markup, /aria-label="专家"/);
  assert.match(markup, /aria-describedby="session-experts-hint"/);
  assert.match(markup, /class="sr-only" id="session-experts-hint">为此对话绑定一位个人专家。/u);
  // The drawn tooltip is decoration; the description above is what is read.
  assert.match(markup, /aria-hidden="true" class="session-menu-tip"/);
  assert.doesNotMatch(markup, /role="tooltip"/);
});

test("the permission mode can be switched mid-run and says it affects later calls", () => {
  // The server switches the session's policy while a run is active and settles
  // the request the turn is blocked on (#1330). The footer control is the only
  // door, so it must stay open — with a title that scopes the change to the
  // tool calls still to come rather than claiming the run cannot be re-scoped.
  const markup = render(true, { approvalMode: "ask_for_dangerous" });
  const trigger = markup.match(/<button[^>]*class="composer-permission[^"]*"[^>]*>/u)?.[0];
  assert.ok(trigger !== undefined, "the permission control is drawn while running");
  assert.doesNotMatch(trigger, /disabled=""/, "the run no longer locks the control");
  assert.match(trigger, /title="权限模式（本轮进行中，更改会影响后续工具调用）"/u);
});

test("the landing arrangement carries the project and the approval mode under the card", () => {
  const chosen = {
    activeProjectId: "p1",
    landing: true,
    projectName: "蛋白质组学",
    projects: [{ id: "p1", name: "蛋白质组学" }],
  };
  const markup = render(false, chosen);
  assert.match(markup, /class="composer is-landing"/);
  assert.match(markup, /有什么需要我帮忙的/u);
  assert.match(markup, /class="composer-strip-project"[\s\S]*蛋白质组学/u);
  // With no project chosen, the item is the invitation rather than a blank —
  // and it reads as one at rest, in the placeholder's own grey.
  const unchosen = render(false, { landing: true });
  assert.match(unchosen, /class="composer-strip-project is-placeholder"/);
  assert.match(unchosen, /选择项目/u);
  // The strip is the landing page's, not the transcript composer's.
  assert.doesNotMatch(render(), /composer-strip/);
});

test("a category chip sits in front of the input and can be taken off", () => {
  const markup = render(false, { landing: true, tag: { kind: "experiment", label: "实验设计" } });
  assert.match(markup, /class="composer-tag"/u);
  assert.match(markup, /data-kind="experiment"/u);
  assert.match(markup, /class="composer-tag-label">实验设计/u);
  assert.match(markup, /aria-label="取消分类"/u);
});

test("the model menu names every row's provider, visibly and accessibly", () => {
  const markup = renderToStaticMarkup(
    <ModelMenu
      models={[
        { id: "m1", model: "kimi-k3", name: "月之暗面 · Kimi-K3", providerId: "p1" } as never,
        // The stored name still carries the old provider: the row must speak for
        // the provider record it resolves now, not for the name snapshot.
        { id: "m2", model: "DeepSeek-V4.1-Flash", name: "旧服务商 · DeepSeek-V4.1-Flash", providerId: "p2" } as never,
        { id: "m3", model: "probe-model", name: "Probe 不可达 · probe-model", providerId: "gone" } as never,
      ]}
      onAdd={() => {}}
      onSelect={() => {}}
      providers={[
        { id: "p1", name: "月之暗面", presetId: "moonshot" } as never,
        { id: "p2", name: "Ark DeepSeek", presetId: "deepseek" } as never,
      ]}
      selectedId="m1"
    />,
  );
  // The row says the provider and the model. Two providers that share the
  // DeepSeek mark are still distinguishable without hovering (#2368).
  assert.match(markup, /model-name-provider">月之暗面 · <\/span><span class="model-name-model">Kimi-K3</u);
  assert.match(markup, /model-name-provider">Ark DeepSeek · <\/span><span class="model-name-model">DeepSeek-V4\.1-Flash</u);
  // The accessible name is the whole string, not the inner label or the title.
  assert.match(markup, /aria-label="月之暗面 · Kimi-K3"/u);
  assert.match(markup, /aria-label="Ark DeepSeek · DeepSeek-V4\.1-Flash"/u);
  assert.match(markup, /data-brand="moonshot"/u);
  assert.equal(markup.split('data-brand="deepseek"').length - 1, 1);
  // A providerId with no provider record falls back to the model half, so the
  // row does not disappear and does not claim a provider it cannot resolve.
  assert.match(markup, /class="model-option-label">Probe 不可达 · probe-model</u);
  assert.match(markup, /aria-label="Probe 不可达 · probe-model"/u);
  // The model in use is ticked once; the others are not.
  assert.equal(markup.split('class="model-option-check"').length - 1, 1);
  assert.equal(markup.split('aria-current="true"').length - 1, 1);
  // Adding one is not a model: it comes after the hairline.
  assert.match(markup, /class="model-menu-divider"[\s\S]*添加自定义模型/u);
});

test("the composer selects a model profile by ID when its display name differs from its API model", async () => {
  const flash = { id: "flash-profile", model: "deepseek-flash", name: "DeepSeek V4.1 Flash 1214" } as never;
  const selections: string[] = [];
  const menu = (selectedId?: string) => (
    <ModelMenu models={[flash]} onAdd={() => {}} onSelect={id => selections.push(id)} selectedId={selectedId} />
  );
  let view!: ReturnType<typeof create>;
  await act(async () => { view = create(menu()); });
  try {
    const option = () => view.root.findByProps({ "data-model-id": "flash-profile", className: "model-option" });
    assert.equal(option().props["aria-label"], "DeepSeek V4.1 Flash 1214");
    assert.equal(option().props["aria-current"], undefined);

    await act(async () => option().props.onClick());
    assert.deepEqual(selections, ["flash-profile"]);
    await act(async () => view.update(menu("flash-profile")));
    assert.equal(option().props["aria-current"], "true");

    const composer = renderToStaticMarkup(composerElement({ models: [flash], selectedModelId: "flash-profile" }));
    assert.match(composer, /class="composer-model-pill" data-model-id="flash-profile"/);
    assert.match(composer, /class="model-name" title="DeepSeek V4\.1 Flash 1214"/);
  } finally {
    await act(async () => view.unmount());
  }
});

test("the model menu hides the thinking line on an endpoint with no thinking control", () => {
  const endpoint = renderToStaticMarkup(
    <ModelMenu
      models={[{ id: "m1", model: "gpt-4o", name: "Plain Chat" } as never]}
      onAdd={() => {}}
      onSelect={() => {}}
      providers={[]}
      selectedId="m1"
      thinking={{ mode: "auto", source: "endpoint" }}
    />,
  );
  // No thinking field reaches the wire, so no line describes a pair — but the
  // menu and its model row still render.
  assert.doesNotMatch(endpoint, /model-menu-thinking/u);
  assert.match(endpoint, /class="model-option-label">Plain Chat</u);

  // A model that does carry thinking keeps the effective pair and its source.
  const model = renderToStaticMarkup(
    <ModelMenu
      models={[{ id: "m1", model: "deepseek-chat", name: "DeepSeek Chat" } as never]}
      onAdd={() => {}}
      onSelect={() => {}}
      providers={[]}
      selectedId="m1"
      thinking={{ effort: "high", mode: "enabled", source: "model" }}
    />,
  );
  assert.match(model, /<p class="model-menu-thinking"[^>]*>思考：开启 · high（模型默认）<\/p>/u);
});

test("the credits model's row carries the 「积分」 badge and the others do not", () => {
  // #2474: the menu has to say which row spends the signed-in account's
  // credits. Two providers serve the same model name here; only the account
  // gateway's row is badged, and the profile with no provider half at all is
  // still told apart by the provider record it points at.
  const models = [
    { id: "m1", model: "shared-model", name: "华为账号积分 · shared-model", providerId: "credits" },
    { id: "m2", model: "Shared-Model", name: "自定义网关 · Shared-Model", providerId: "custom" },
    { id: "m3", model: "kimi-k3", name: "月之暗面 · Kimi-K3", providerId: "moonshot" },
  ] as never;
  const markup = renderToStaticMarkup(
    <ModelMenu
      models={models}
      onAdd={() => {}}
      onSelect={() => {}}
      providers={[
        { id: "credits", name: CREDITS_PROVIDER_NAME, presetId: "custom" } as never,
        { id: "custom", name: "自定义网关", presetId: "custom" } as never,
        { id: "moonshot", name: "月之暗面", presetId: "moonshot" } as never,
      ]}
      selectedId="m1"
    />,
  );
  // One row's own markup: the chunk after its opening tag, up to its close.
  const row = (needle: string) =>
    markup.split("<button ").slice(1)
      .map((chunk) => chunk.slice(0, chunk.indexOf("</button>")))
      .find((chunk) => chunk.includes(needle)) ?? "";
  // One badge in the whole menu, on the credits row only.
  assert.equal(markup.split('class="model-option-badge"').length - 1, 1);
  // The name and the badge share one text group, so the row's own 12px gap
  // separates that group from the tick instead of pushing the badge away from
  // the name (#2474 follow-up).
  assert.match(row("华为账号积分"),
    /<span class="model-option-text"><span class="model-option-label" title="华为账号积分 · shared-model">shared-model<\/span><span [^>]*class="model-option-badge"[^>]*>积分<\/span><\/span>/u,
    "the badge follows the model name inside the row's text group");
  assert.match(row("华为账号积分"), /class="model-option-badge"[\s\S]*class="model-option-check"/u,
    "and before the tick of the row in use");
  // A row with no badge keeps the same group with only its name in it, so the
  // group's 6px gap has nothing to separate and no extra space appears.
  assert.match(row("自定义网关"),
    /<span class="model-option-text"><span class="model-option-label model-name-split"><span class="model-name-provider">自定义网关 · <\/span><span class="model-name-model">Shared-Model<\/span><\/span><\/span>/u,
    "a plain row's text group holds only its name");
  // The badge is grey type in a grey box, not an emoji or a colour-only dot.
  assert.match(markup, /title="这个模型使用华为账号积分计费"/u);
  // A screen reader cannot see the box, so the row's own name says it.
  assert.match(markup, /aria-label="华为账号积分 · shared-model，积分模型"/u);
  // The custom gateway and the other provider's rows keep the plain name.
  assert.match(markup, /aria-label="自定义网关 · Shared-Model"/u);
  assert.match(markup, /aria-label="月之暗面 · Kimi-K3"/u);
  assert.doesNotMatch(row("自定义网关"), /model-option-badge/u);
  assert.doesNotMatch(row("月之暗面"), /model-option-badge/u);
  // The row in use is still ticked once, and the badge does not replace it.
  assert.equal(markup.split('class="model-option-check"').length - 1, 1);
});

test("the credits badge's box and its name spacing come from the stylesheet", () => {
  // #2474 follow-up: the frame's corners have to be visibly rounded, the word
  // has to sit centred in both axes, and the name-to-badge distance has to be
  // one letter wide rather than the row's 12px gap. Read from the shipped
  // sheets, not from a copy of the values in this file.
  const design = stylesheet(import.meta.url, "design.css");
  const tokens = stylesheet(import.meta.url, "tokens.css");

  const badgeRules = baseRules(design, ".model-option-badge");
  assert.equal(badgeRules.length, 1, "one base rule paints the badge");
  const badge = badgeRules[0]!;
  // The text is centred by the flex box, not by padding/line-height arithmetic.
  assert.equal(declaration(badge, "display"), "inline-flex");
  assert.equal(declaration(badge, "align-items"), "center");
  assert.equal(declaration(badge, "justify-content"), "center");
  // The badge is a flex item, so it is centred with align-self, not a baseline
  // hack that would move its centre off the model name's.
  assert.equal(declaration(badge, "align-self"), "center");
  assert.equal(declaration(badge, "vertical-align"), undefined);
  // A fixed height the glyphs are centred inside, whatever the line box is.
  assert.equal(declaration(badge, "height"), "18px");
  assert.equal(declaration(badge, "box-sizing"), "border-box");
  assert.equal(declaration(badge, "line-height"), "1");
  assert.equal(declaration(badge, "padding"), "0 6px");
  // The name truncates on a narrow menu; the badge keeps its whole box.
  assert.equal(declaration(badge, "flex"), "0 0 auto");
  assert.equal(declaration(badge, "white-space"), "nowrap");
  assert.equal(declaration(badge, "font-size"), "11px");
  // 6px of radius, named through tokens.css so the value cannot drift silently.
  assert.equal(resolve(declaration(badge, "border-radius") ?? "", tokens), "6px");

  // Name and badge are one group: 6px apart, centred on each other's axis.
  const groupRules = baseRules(design, ".model-option-text");
  assert.equal(groupRules.length, 1, "one base rule lays out the text group");
  const group = groupRules[0]!;
  assert.equal(declaration(group, "display"), "flex");
  assert.equal(declaration(group, "align-items"), "center");
  assert.equal(declaration(group, "gap"), "6px", "one letter width between the name and the badge");
  assert.equal(declaration(group, "flex"), "1 1 auto");
  assert.equal(declaration(group, "min-width"), "0");

  // Inside the group only the name may shrink, and it still ellipsises. It must
  // not grow to fill the group: that pushes the badge to the tick, which is the
  // defect this grouping fixes — a short name is what exposes it.
  const label = baseRules(design, ".model-option-label")[0]!;
  assert.equal(declaration(label, "min-width"), "0");
  assert.equal(declaration(label, "overflow"), "hidden");
  assert.equal(declaration(label, "text-overflow"), "ellipsis");
  assert.equal(declaration(label, "white-space"), "nowrap");
  const inGroup = baseRules(design, ".model-option-text > .model-option-label");
  assert.equal(inGroup.length, 1, "the group scopes the name's flex");
  assert.equal(declaration(inGroup[0]!, "flex"), "0 1 auto",
    "the name sizes to its content inside the group instead of growing");
  assert.equal(declaration(label, "flex"), "1 1 auto", "the add row's label is not in a group");

  // The row keeps the 12px gap the icon and the tick need; the name-to-badge
  // distance is the group's gap now.
  assert.equal(declaration(baseRules(design, ".model-option")[0]!, "gap"), "12px");
});

test("the credits badge speaks English on an English surface", () => {
  setLanguage("en");
  try {
    const markup = renderToStaticMarkup(
      <ModelMenu
        models={[
          { id: "m1", model: "shared-model", name: "HUAWEI account credits · shared-model", providerId: "credits" },
          { id: "m2", model: "kimi-k3", name: "Custom gateway · Kimi-K3", providerId: "custom" },
        ] as never}
        onAdd={() => {}}
        onSelect={() => {}}
        providers={[
          { id: "credits", name: CREDITS_PROVIDER_NAME } as never,
          { id: "custom", name: "Custom gateway" } as never,
        ]}
      />,
    );
    assert.equal(markup.split('class="model-option-badge"').length - 1, 1);
    assert.match(markup, /class="model-option-badge"[^>]*>Credits<\/span>/u);
    // The provider was written under its Chinese name; like the badge's own
    // words, its name follows the interface language.
    assert.match(markup, /aria-label="HUAWEI ID credits · shared-model, credits model"/u);
    assert.match(markup, /title="This model is billed to your HUAWEI account credits"/u);
    const customRow = markup.split("<button ").slice(1)
      .map((chunk) => chunk.slice(0, chunk.indexOf("</button>")))
      .find((chunk) => chunk.includes("Kimi-K3")) ?? "";
    assert.doesNotMatch(customRow, /model-option-badge/u);
  } finally {
    setLanguage("zh-CN");
  }
});

test("a credits row names its model alone; a plain row and the pill name the provider and the model in two halves", () => {
  // 积分 marks the credits rows, so they leave the provider out of their
  // visible name: `华为账号积分 · credits-current-model` did not fit a row.
  // The full name stays in the title and, with the badge, in the row's
  // accessible name. A row of another provider keeps its provider on the
  // face (#2368).
  const models = [
    { id: "old", model: "retired-model", name: "华为账号积分 · retired-model", providerId: "credits" },
    { id: "plain", model: "Shared-Model", name: "自定义网关 · Shared-Model", providerId: "custom" },
  ];
  const providers = [
    { id: "credits", name: CREDITS_PROVIDER_NAME, presetId: "custom" },
    { id: "custom", name: "自定义网关", presetId: "custom" },
  ];
  const markup = renderToStaticMarkup(
    <ModelMenu models={models as never} onAdd={() => {}} onSelect={() => {}} providers={providers as never} />,
  );

  const row = (modelId: string) => markup.split('class="model-option"').slice(1)
    .map((chunk) => chunk.slice(0, chunk.indexOf("</button>")))
    .find((chunk) => chunk.includes(`data-model-id="${modelId}"`)) ?? "";
  assert.match(row("old"), /<span class="model-option-label" title="华为账号积分 · retired-model">retired-model<\/span>/u);
  assert.doesNotMatch(row("old"), /model-name-split/u);
  // A row of another provider keeps its provider on the face, in two halves.
  assert.match(row("plain"), /model-name-provider">自定义网关 · <\/span><span class="model-name-model">Shared-Model</u);

  // The composer's pill gives the line to the model: the provider half is the
  // one that shrinks and ellipsises, the model half keeps its width unless it
  // alone is wider than the whole line.
  const design = stylesheet(import.meta.url, "design.css");
  const line = baseRules(design, ".model-name-split")[0]!;
  assert.equal(declaration(line, "display"), "flex");
  assert.equal(declaration(line, "min-width"), "0");
  const provider = baseRules(design, ".model-name-provider")[0]!;
  assert.equal(declaration(provider, "flex"), "0 1 auto");
  assert.equal(declaration(provider, "min-width"), "0");
  assert.equal(declaration(provider, "text-overflow"), "ellipsis");
  const model = baseRules(design, ".model-name-model")[0]!;
  assert.equal(declaration(model, "flex"), "0 0 auto");
  assert.equal(declaration(model, "max-width"), "100%");
  assert.equal(declaration(model, "text-overflow"), "ellipsis");

  // The menu is wide enough for a model name on one line, and a credits name
  // wider than a row wraps rather than being cut to an ellipsis. A row of
  // another provider keeps both halves: the provider's width, then the model
  // wrapping to a second line (#2368).
  assert.equal(declaration(baseRules(design, ".composer-dropdown.is-models")[0]!, "width"), "400px");
  const menuLabel = baseRules(design, ".model-option-text > .model-option-label:not(.model-name-split)")[0]!;
  assert.equal(declaration(menuLabel, "white-space"), "normal");
  assert.equal(declaration(menuLabel, "overflow-wrap"), "anywhere");
  const menuLine = baseRules(design, ".model-option-label.model-name-split")[0]!;
  assert.equal(declaration(menuLine, "flex-wrap"), "wrap");
  assert.equal(
    declaration(baseRules(design, ".model-option-label.model-name-split > .model-name-provider")[0]!, "flex"),
    "0 0 auto",
  );
  assert.equal(
    declaration(baseRules(design, ".model-option-label.model-name-split > .model-name-model")[0]!, "flex"),
    "0 1 auto",
  );

  // Removing a model is not the menu's to offer: a retired credits model is
  // deleted from its row in 设置 › 模型.
  assert.equal(markup.includes("model-option-delete"), false);
  assert.equal(renderToStaticMarkup(
    <ModelMenu
      models={[models[0]] as never}
      onAdd={() => {}}
      onSelect={() => {}}
      providers={providers as never}
    />,
  ).includes("已下线"), false);
});

test("a row's mark comes from its provider, then from its name", () => {
  const providers = [
    { id: "p1", presetId: "dashscope" } as never,
    { id: "p2", name: "自定义网关" } as never,
  ];
  assert.equal(modelBrand({ model: "qwen-max", name: "阿里云百炼 · qwen-max", providerId: "p1" }, providers), "dashscope");
  // A custom gateway says nothing about what it serves, so the model name is
  // what the row goes on.
  assert.equal(modelBrand({ model: "qwen-max", name: "自定义网关 · qwen-max", providerId: "p2" }, providers), "dashscope");
  // A standalone profile has only its name to go on.
  assert.equal(modelBrand({ model: "glm-5", name: "glm-5" }), "zhipu");
  assert.equal(modelBrand({ model: "my-model", name: "my-model" }), "custom");
  assert.equal(modelLabel("月之暗面 · Kimi-K3"), "Kimi-K3");
  assert.equal(modelLabel("Kimi-K3"), "Kimi-K3");
});

test("a design's command is a token in front of the sentence, not text", () => {
  const markup = render(false, {
    seededCommand: { command: "/evolve-design --algorithm puct", nonce: 1, owner: "s1", text: "让压缩比更高" },
    surfaceKey: "s1",
  });
  assert.match(markup, /class="composer-command"/u);
  assert.match(markup, /composer-command-text">\/evolve-design --algorithm puct</u);
  // The goal the dialog collected is the sentence after the token, ready to be
  // completed.
  assert.match(markup, /<textarea[^>]*>让压缩比更高<\/textarea>/u);
  // The dialog proposed the search, so the token can be taken back: it carries
  // its own ✕ rather than leaving sending as the only way out.
  assert.match(markup, /aria-label="移除指令"/u);
  // Once a search is seeded the composer is not waiting for any request; it
  // asks for the one sentence the design still needs.
  assert.match(markup, /placeholder="请描述你想要优化的对象和评估标准"/u);
  assert.equal(render(false).includes("请描述你想要优化的对象和评估标准"), false);
});

test("sending a seeded design joins the token to the sentence once", async () => {
  const sent: { command?: string; content: string }[] = [];
  let view;
  await act(async () => {
    view = create(
      <Composer
        attachments={[]}
        landing
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={(content, command) => { sent.push({ command, content }); }}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        seededCommand={{ command: "/evolve-design --algorithm puct", nonce: 1, owner: "s1", text: "让压缩比更高" }}
        surfaceKey="s1"
        selectedModelId="m1"
        uploading={false}
      />,
    );
  });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    await act(async () => {
      (area.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "让压缩比更高，并且要快" },
      });
    });
    // The dialog keeps the last word on the flags, so sending from the composer
    // carries the token as seeded — there is no second confirmation dialog.
    const send = view.root.findByProps({ "aria-label": "发送" });
    await act(async () => { (send.props.onClick as () => void)(); });
    assert.deepEqual(sent, [
      { command: "/evolve-design --algorithm puct", content: "让压缩比更高，并且要快" },
    ]);
    // The token belonged to that message: the next draft starts empty.
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "");
    assert.equal(view.root.findAllByType("span").some((node) => node.props.className === "composer-command"), false);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a seeded design carries the parameters the dialog collected", async () => {
  // The starting values and the editable set are part of the same message as
  // the flags: closing the dialog must not leave them behind.
  const sent: { command?: string; content: string; direction?: unknown }[] = [];
  const direction = { baseline: '{"ratio": 9}', editable: ["ratio"] };
  let view;
  await act(async () => {
    view = create(
      <Composer
        attachments={[]}
        landing
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={(content, command, carried) => { sent.push({ command, content, direction: carried }); }}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        seededCommand={{ command: "/evolve-design --algorithm puct", direction, nonce: 1, owner: "s1", text: "让压缩比更高" }}
        surfaceKey="s1"
        selectedModelId="m1"
        uploading={false}
      />,
    );
  });
  try {
    const send = view.root.findByProps({ "aria-label": "发送" });
    await act(async () => { (send.props.onClick as () => void)(); });
    assert.deepEqual(sent, [
      { command: "/evolve-design --algorithm puct", content: "让压缩比更高", direction },
    ]);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a design's flags can be taken back without losing the sentence", async () => {
  const cleared: string[] = [];
  const element = (seededCommand: { command: string; nonce: number; owner: string; text: string } | undefined) => (
    <Composer
      attachments={[]}
      landing
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onClearAttachments={() => {}}
      onClearCommand={() => { cleared.push("cleared"); }}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={() => { cleared.push("sent"); }}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      running={false}
      seededCommand={seededCommand}
      selectedModelId="m1"
      surfaceKey="s1"
      uploading={false}
    />
  );
  const seeded = { command: "/evolve-design --algorithm puct", nonce: 1, owner: "s1", text: "让压缩比更高" };
  let view;
  await act(async () => { view = create(element(seeded)); });
  try {
    const close = view.root.findByProps({ "aria-label": "移除指令" });
    await act(async () => { (close.props.onClick as () => void)(); });
    // The flags are gone and nothing was sent; the goal the dialog collected
    // is still the draft, because it is the reader's sentence.
    assert.equal(view.root.findAllByType("span").some((node) => node.props.className === "composer-command"), false);
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "让压缩比更高");
    assert.deepEqual(cleared, ["cleared"]);

    // The shell dropping the seed takes the token with it — this is what a
    // session switch does, and the composer survives that switch.
    await act(async () => { view.update(element({ ...seeded, nonce: 2 })); });
    assert.equal(view.root.findAllByType("span").some((node) => node.props.className === "composer-command"), true);
    await act(async () => { view.update(element(undefined)); });
    assert.equal(view.root.findAllByType("span").some((node) => node.props.className === "composer-command"), false);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a page restored with a sentence starts from it, token and parameters included", async () => {
  const direction = { baseline: '{"ratio": 9}', editable: ["ratio"] };
  const reports: ComposerDraft[] = [];
  const sent: { command?: string; content: string; direction?: unknown }[] = [];
  let view;
  await act(async () => {
    view = create(composerElement({
      initialDraft: { command: "/evolve-design --algorithm puct", direction, text: "让压缩比更高" },
      onDraftChange: (draft) => reports.push(draft),
      onSend: (content, command, carried) => { sent.push({ command, content, direction: carried }); },
    }));
  });
  try {
    // The first frame already holds the sentence and the token: the shell read
    // them from the page's saved draft, not from a seed that would arrive later.
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "让压缩比更高");
    assert.equal(
      view.root.findAllByType("span").some((node) => node.props.className === "composer-command"),
      true,
    );
    // A restored token has no seed behind it, so the mount must not take it
    // away as an empty-seed cleanup would.
    assert.deepEqual(reports.at(-1), {
      command: "/evolve-design --algorithm puct",
      direction,
      text: "让压缩比更高",
    });

    const send = view.root.findByProps({ "aria-label": "发送" });
    await act(async () => { (send.props.onClick as () => void)(); });
    assert.deepEqual(sent, [{
      command: "/evolve-design --algorithm puct",
      content: "让压缩比更高",
      direction,
    }]);
    // The sentence was sent, so the field (and the report behind it) is empty.
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "");
    assert.deepEqual(reports.at(-1), { text: "" });
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("the composer reports the sentence itself, not only whether it has one", async () => {
  const reports: ComposerDraft[] = [];
  let view;
  await act(async () => {
    view = create(composerElement({ onDraftChange: (draft) => reports.push(draft) }));
  });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    await act(async () => {
      (area.props.onChange as (event: { target: { value: string } }) => void)({
        target: { value: "切换页面后还要看到这句话" },
      });
    });
    assert.deepEqual(reports.at(-1), { text: "切换页面后还要看到这句话" });
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a restored sentence is not replaced by a seed that only fills empty fields", async () => {
  const refused: { origin?: string; text: string }[] = [];
  let view;
  await act(async () => {
    view = create(composerElement({
      initialDraft: { text: "我自己写的" },
      onSeedRefused: (seed) => refused.push({ origin: seed.origin, text: seed.text }),
      seededCommand: { nonce: 1, onlyIfEmpty: true, owner: "s1", text: "队列召回的一句" },
    }));
  });
  try {
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "我自己写的");
    assert.deepEqual(refused, [{ origin: undefined, text: "队列召回的一句" }]);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a deleted model is shown as unavailable instead of selecting the first profile", () => {
  const markup = render(false, { selectedModelId: null, unavailableModel: true });
  assert.match(markup, /原模型已删除，请重新选择/u);
  assert.doesNotMatch(markup, /class="model-name">测试模型/u);
});

test("the permission selector follows the + and settings buttons and names the active mode", () => {
  const markup = render(false, { approvalMode: "ask_for_dangerous" });
  const plus = markup.indexOf('class="composer-plus"');
  const settings = markup.indexOf("composer-settings");
  const selector = markup.indexOf("composer-permission");
  assert.ok(plus >= 0 && settings > plus, "+ then settings are drawn first");
  assert.ok(selector > settings, "the selector is the third control, not tucked into the menu");
  assert.match(markup, /aria-label="请求批准"/u);
  assert.match(markup, /composer-permission-label">请求批准</u);
  assert.doesNotMatch(markup, /composer-permission is-danger/u, "the asking mode is not the warning colour");
});

test("full access is the one mode drawn in the warning colour", () => {
  const markup = render(false, { approvalMode: "always_allow" });
  assert.match(markup, /class="composer-permission is-danger"/u);
  assert.match(markup, /composer-permission-label">完全访问</u);
  assert.match(markup, /aria-label="完全访问"/u);
});

test("auto is named in the selector without the warning colour", () => {
  const markup = render(false, { approvalMode: "auto" });
  assert.match(markup, /composer-permission-label">自动审批</u);
  assert.match(markup, /aria-label="自动审批"/u);
  assert.doesNotMatch(markup, /composer-permission is-danger/u);
});

test("the selector opens the two scope explanations and reports the choice", async () => {
  const chosen: string[] = [];
  // Opening a composer menu registers a document-level dismissal listener; this
  // suite mounts React without a DOM, so the one call it makes is stubbed.
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  let view;
  await act(async () => {
    view = create(
      <Composer
        surfaceKey="s1"
        approvalMode="always_allow"
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={(mode) => { chosen.push(mode); }}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        selectedModelId="m1"
        uploading={false}
      />,
    );
  });
  try {
    const trigger = view.root.findByProps({ "aria-label": "完全访问" });
    await act(async () => {
      (trigger.props.onClick as (event: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
    });
    const opened = JSON.stringify(view.toJSON());
    assert.match(opened, /编辑外部文件和使用互联网时始终询问/u);
    assert.match(opened, /可不受限制地访问互联网和您电脑上的任何文件/u);
    const asking = view.root.findByProps({ "aria-label": "请求批准" });
    await act(async () => { (asking.props.onClick as () => void)(); });
    assert.deepEqual(chosen, ["ask_for_dangerous"]);
  } finally {
    await act(async () => { view.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("with nothing remembered the control asks for approval", () => {
  // The shell resolves the effective default (project or global defaultApprovalMode)
  // before the composer sees it; when nothing is set anywhere that default is asking,
  // so the closed control never needs a third state (#1204 owner decision).
  const markup = render();
  assert.match(markup, /aria-label="请求批准"/u);
  assert.match(markup, /composer-permission-label">请求批准</u);
  assert.doesNotMatch(markup, /is-danger/u, "asking is not the warning colour");
});

test("with no mode chosen neither permission option claims to be the choice", () => {
  const markup = renderToStaticMarkup(<PermissionFlyout onApprovalMode={() => {}} onClose={() => {}} />);
  assert.equal(markup.split("is-selected").length - 1, 0, "no row is marked");
  assert.equal(markup.split("session-flyout-check").length - 1, 0, "no tick is drawn");
});

test("a send that answers false keeps the draft, and the same send then goes out", async () => {
  // The Idea Tree card defers by answering `false`; the words have to stay in the
  // box until it confirms, or the reader loses what they typed.
  const attempts: string[] = [];
  let accept = false;
  let view: { root: never; unmount: () => void };
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  await act(async () => {
    view = create(
      <Composer
        surfaceKey="s1"
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={(content) => { attempts.push(content); return accept; }}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        selectedModelId="m1"
        uploading={false}
      />,
    ) as never;
  });
  try {
    const textarea = (view!.root as unknown as { findByType: (type: string) => { props: { onChange?: (event: { target: { value: string } }) => void; value?: string } } })
      .findByType("textarea");
    await act(async () => { textarea.props.onChange?.({ target: { value: "/idea-tree-team 分析钙钛矿" } }); });

    const send = (view!.root as unknown as { findAllByType: (type: string) => { props: { "aria-label"?: string; onClick?: () => void } }[] })
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === TEXT.composer.send);
    assert.ok(send, "the send button is drawn");

    await act(async () => { send!.props.onClick?.(); });
    assert.deepEqual(attempts, ["/idea-tree-team 分析钙钛矿"], "the send was attempted");
    // The deferred send answered false, so the draft is untouched.
    assert.equal(textarea.props.value, "/idea-tree-team 分析钙钛矿");

    // The card confirmed: the same words, sent once, and the box is cleared.
    accept = true;
    await act(async () => { send!.props.onClick?.(); });
    assert.deepEqual(attempts, ["/idea-tree-team 分析钙钛矿", "/idea-tree-team 分析钙钛矿"]);
    assert.equal(textarea.props.value, "");
  } finally {
    await act(async () => { view!.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("a send preparing the account session keeps the draft and blocks a second press", async () => {
  // The desktop refreshes a due account session before a credits-model send.
  // While that wait runs the draft has to stay visible and the press has to be
  // taken already, or it reads as "gone, not sent" and invites a duplicate.
  const attempts: string[] = [];
  let release: ((sent: boolean) => void) | undefined;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  let view: ReturnType<typeof create> | undefined;
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  await act(async () => {
    view = create(
      <Composer
        surfaceKey="s1"
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={(content) => { attempts.push(content); return pending; }}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        selectedModelId="m1"
        uploading={false}
      />,
    );
  });
  assert.ok(view);
  try {
    const textarea = view.root.findByType("textarea");
    const onChange = textarea.props.onChange as ((event: { target: { value: string } }) => void) | undefined;
    await act(async () => { onChange?.({ target: { value: "准备发送的消息" } }); });

    const send = view.root.findAllByType("button")
      .find((node) => node.props["aria-label"] === TEXT.composer.send);
    assert.ok(send, "the send button is drawn");
    const onClick = send.props.onClick as (() => void) | undefined;

    await act(async () => { onClick?.(); });
    assert.deepEqual(attempts, ["准备发送的消息"], "the send was attempted once");

    const waiting = view.root.findAllByType("button")
      .find((node) => node.props["aria-label"] === TEXT.composer.send);
    assert.ok(waiting, "the send button is still drawn");
    assert.equal(textarea.props.value, "准备发送的消息", "the draft stays while the session is prepared");
    assert.equal(textarea.props.disabled, true, "the input waits with the draft");
    assert.equal(waiting.props.disabled, true, "a second press cannot start a second send");

    const waitingClick = waiting.props.onClick as (() => void) | undefined;
    await act(async () => { waitingClick?.(); });
    assert.deepEqual(attempts, ["准备发送的消息"], "the waiting press is not duplicated");

    assert.ok(release);
    await act(async () => { release(true); await pending; });
    assert.equal(textarea.props.value, "", "the draft clears once the send starts");
    assert.equal(textarea.props.disabled, false);
  } finally {
    await act(async () => { view?.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("two send clicks in the same task submit once for a synchronous send, then send again", async () => {
  // #3090: two clicks in one task share the pre-send closure, whose `canSend`
  // still sees the old draft. The synchronous ref guard has to hold until the
  // cleared draft commits, not release as soon as `setText("")` is queued.
  const attempts: string[] = [];
  let view;
  await act(async () => {
    view = create(composerElement({
      onSend: (content) => { attempts.push(content); return true; },
    }));
  });
  assert.ok(view);
  try {
    const textarea = view.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange?.({ target: { value: "/evolve-design 压缩比实验" } });
    });
    const send = view.root.findByProps({ "aria-label": TEXT.composer.send });
    const onClick = send.props.onClick as () => void;
    await act(async () => {
      onClick();
      onClick();
    });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验"], "two clicks in one task submit one message");
    assert.equal(view.root.findByType("textarea").props.value, "", "the cleared draft commits");

    const nextArea = view.root.findByType("textarea");
    await act(async () => {
      nextArea.props.onChange?.({ target: { value: "第二条消息" } });
    });
    const nextSend = view.root.findByProps({ "aria-label": TEXT.composer.send });
    await act(async () => { (nextSend.props.onClick as () => void)(); });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验", "第二条消息"],
      "the guard releases after the cleared draft commits, so a later send still works");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("two send clicks in the same task wait on one pending send, then allow another", async () => {
  const attempts: string[] = [];
  let release: ((sent: boolean) => void) | undefined;
  const pending = new Promise<boolean>((resolve) => { release = resolve; });
  let view;
  await act(async () => {
    view = create(composerElement({
      onSend: (content) => {
        attempts.push(content);
        return attempts.length === 1 ? pending : true;
      },
    }));
  });
  assert.ok(view);
  try {
    let textarea = view.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange?.({ target: { value: "/evolve-design 压缩比实验" } });
    });
    const send = view.root.findByProps({ "aria-label": TEXT.composer.send });
    const onClick = send.props.onClick as () => void;
    await act(async () => {
      onClick();
      onClick();
    });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验"], "the pending send is only started once");
    assert.equal(textarea.props.value, "/evolve-design 压缩比实验", "the draft stays while the send is pending");
    assert.equal(view.root.findByProps({ "aria-label": TEXT.composer.send }).props.disabled, true);

    assert.ok(release);
    await act(async () => { release(true); await pending; });
    assert.equal(view.root.findByType("textarea").props.value, "", "the draft clears after the send settles");
    assert.equal(view.root.findByProps({ "aria-label": TEXT.composer.send }).props.disabled, true,
      "the button stays disabled for the empty draft");

    textarea = view.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange?.({ target: { value: "第二条消息" } });
    });
    const nextSend = view.root.findByProps({ "aria-label": TEXT.composer.send });
    await act(async () => { (nextSend.props.onClick as () => void)(); });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验", "第二条消息"],
      "the guard releases after the pending send settles");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a rejected send keeps the draft and releases the guard for a retry", async () => {
  const attempts: string[] = [];
  let shouldFail = true;
  let view;
  await act(async () => {
    view = create(composerElement({
      onSend: (content) => {
        attempts.push(content);
        return shouldFail ? Promise.reject(new Error("send failed")) : true;
      },
    }));
  });
  assert.ok(view);
  try {
    const textarea = view.root.findByType("textarea");
    await act(async () => {
      textarea.props.onChange?.({ target: { value: "/evolve-design 压缩比实验" } });
    });
    const send = view.root.findByProps({ "aria-label": TEXT.composer.send });
    const onClick = send.props.onClick as () => void;
    await act(async () => {
      onClick();
      onClick();
    });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验"], "two clicks in one task submit one message");
    assert.equal(textarea.props.value, "/evolve-design 压缩比实验", "a failed send keeps the draft");

    shouldFail = false;
    await act(async () => { (send.props.onClick as () => void)(); });
    assert.deepEqual(attempts, ["/evolve-design 压缩比实验", "/evolve-design 压缩比实验"],
      "the guard releases after a failed send so the same draft can be sent again");
    assert.equal(textarea.props.value, "", "the retry clears the draft");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("the idea-tree row hands the composer draft to the parameters card", async () => {
  // The card's token carries the objective, and `create_idea_research` needs
  // one, so a sentence the reader already wrote is handed to the card instead of
  // being dropped when it opens — the row used to be called with no text at all.
  const received: string[] = [];
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  const mounted: Array<ReturnType<typeof create>> = [];
  await act(async () => {
    mounted.push(create(
      <Composer
        surfaceKey="s1"
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onCreateProject={() => {}}
        onIdeaTree={(draft) => { received.push(draft); }}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={() => true}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        selectedModelId="m1"
        uploading={false}
      />,
    ));
  });
  const view = mounted[0];
  assert.ok(view, "the composer mounted");
  try {
    const textarea = view.root.findByType("textarea");
    await act(async () => { textarea.props.onChange?.({ target: { value: "研究钙钛矿带隙" } }); });

    const trigger = view.root.findAllByType("button").find((node) => node.props["aria-label"] === "会话设置");
    assert.ok(trigger, "会话设置 is drawn");
    await act(async () => { trigger.props.onClick?.({ stopPropagation() {} }); });

    const row = view.root.findAllByType("span")
      .find((node) => node.props.className === "session-menu-label" && node.props.children === TEXT.composer.ideaTree)?.parent;
    assert.ok(row, "the idea-tree row is drawn");
    await act(async () => { row.props.onClick?.(); });

    assert.deepEqual(received, ["研究钙钛矿带隙"], "the draft rides with the row");
  } finally {
    await act(async () => { view.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("a seeded idea-tree token sends the command with the task written under it", async () => {
  // The parameters card seeds this token instead of sending anything, so the
  // send is the reader's: the composer hands the shell the command and the
  // sentence as the two halves of one message.
  const sent: { content: string; command?: string }[] = [];
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  const mounted: Array<ReturnType<typeof create>> = [];
  await act(async () => {
    mounted.push(create(
      <Composer
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onClearCommand={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={(content, command) => { sent.push({ content, command }); return true; }}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        seededCommand={{ command: "/idea-tree-team", nonce: 1, owner: "s1", text: "研究钙钛矿带隙" }}
        surfaceKey="s1"
        selectedModelId="m1"
        uploading={false}
      />,
    ));
  });
  const view = mounted[0];
  assert.ok(view, "the composer mounted");
  try {
    const send = view.root.findAllByType("button").find((node) => node.props["aria-label"] === TEXT.composer.send);
    assert.ok(send, "the send button is drawn");
    await act(async () => { send.props.onClick?.(); });
    assert.deepEqual(sent, [{ command: "/idea-tree-team", content: "研究钙钛矿带隙" }],
      "the token and its task leave as one message");
  } finally {
    await act(async () => { view.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("an idea-tree token without a task cannot be sent, and asks for a research task", async () => {
  // The parameters card seeds the token with an empty box; the reader has to
  // write the question before anything can leave, and the box has to ask for a
  // research task rather than a design goal.
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  const mounted: Array<ReturnType<typeof create>> = [];
  await act(async () => {
    mounted.push(create(
      <Composer
        attachments={[]}
        models={[{ id: "m1", name: "测试模型" } as never]}
        onApprovalMode={() => {}}
        onClearAttachments={() => {}}
        onClearCommand={() => {}}
        onCreateProject={() => {}}
        onOpenSettings={() => {}}
        onRemoveAttachment={() => {}}
        onRetryAttachment={() => {}}
        onSelectModel={() => {}}
        onSelectProject={() => {}}
        onSend={() => true}
        onStop={() => {}}
        onUpload={() => {}}
        projects={[]}
        running={false}
        seededCommand={{ command: "/idea-tree-team", nonce: 1, owner: "s1", text: "" }}
        surfaceKey="s1"
        selectedModelId="m1"
        uploading={false}
      />,
    ));
  });
  const view = mounted[0];
  assert.ok(view, "the composer mounted");
  try {
    const send = () => view.root.findAllByType("button").find((node) => node.props["aria-label"] === TEXT.composer.send);
    const button = send();
    assert.ok(button, "the send button is drawn");
    const textarea = view.root.findByType("textarea");

    assert.equal(button.props.disabled, true, "an empty task cannot be sent");
    assert.equal(textarea.props.placeholder, TEXT.composer.ideaTreePlaceholder,
      "the token asks for a research task, not a design goal");
    // #1631: a disabled button alone would be silent about why. The hint names
    // the missing task and is attached to the box for a screen reader.
    const hint = view.root.findAllByProps({ className: "composer-hint" })[0];
    assert.ok(hint, "the composer says what is missing");
    assert.equal(hint.children.map(String).join(""), TEXT.composer.ideaTreeTaskMissing);
    assert.equal(hint.props.role, "status", "the hint is announced, not decoration");
    assert.equal(textarea.props["aria-describedby"], "composer-idea-task-hint",
      "the box points at the reason it cannot send");

    await act(async () => { textarea.props.onChange?.({ target: { value: "研究钙钛矿带隙" } }); });
    const enabled = send();
    assert.ok(enabled, "the send button is drawn");
    assert.equal(enabled.props.disabled, false, "writing the task enables the send");
    assert.equal(view.root.findAllByProps({ className: "composer-hint" }).length, 0,
      "the hint goes away with the condition that drew it");
  } finally {
    await act(async () => { view.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

/** A composer whose sends are recorded, for the cases that type and press. */
const recordingComposer = (sent: { content: string; command?: string }[]) => (
  <Composer
    attachments={[]}
    models={[{ id: "m1", name: "测试模型" } as never]}
    onApprovalMode={() => {}}
    onClearAttachments={() => {}}
    onCreateProject={() => {}}
    onOpenSettings={() => {}}
    onRemoveAttachment={() => {}}
    onRetryAttachment={() => {}}
    onSelectModel={() => {}}
    onSelectProject={() => {}}
    onSend={(content, command) => { sent.push({ content, command }); return true; }}
    onStop={() => {}}
    onUpload={() => {}}
    projects={[]}
    running={false}
    surfaceKey="s1"
    selectedModelId="m1"
    uploading={false}
  />
);

test("a typed bare Idea Tree command cannot be sent, and says which task is missing", async () => {
  // #1631: the complaint was a send button that looked available, plus an Enter
  // that left the window unchanged. The draft is the command alone, so nothing
  // can start a research — the button is disabled and a hint asks for the task
  // instead of letting the press look like the UI broke.
  const sent: { content: string; command?: string }[] = [];
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  let view: ReturnType<typeof create> | undefined;
  await act(async () => { view = create(recordingComposer(sent)); });
  assert.ok(view, "the composer mounted");
  // The closures below run after the assert, where narrowing of `view` is gone.
  const mounted = view;
  try {
    const textarea = mounted.root.findByType("textarea");
    const send = () => mounted.root.findAllByType("button")
      .find((node) => node.props["aria-label"] === TEXT.composer.send);
    const hint = () => mounted.root.findAllByProps({ className: "composer-hint" })[0];

    await act(async () => { textarea.props.onChange?.({ target: { value: "/idea-tree" } }); });
    assert.equal(send()?.props.disabled, true, "a bare command cannot start a research");
    assert.equal(hint()?.children.map(String).join(""), TEXT.composer.ideaTreeTaskMissing,
      "the hint says the research task is missing");

    // Neither the button nor Enter can slip the draft through while it is bare.
    await act(async () => { send()?.props.onClick?.(); });
    await act(async () => { textarea.props.onKeyDown?.({ key: "Enter", shiftKey: false, preventDefault() {} }); });
    assert.deepEqual(sent, [], "a bare command stays in the box");

    await act(async () => { textarea.props.onChange?.({ target: { value: "/idea-tree 研究钙钛矿带隙" } }); });
    assert.equal(send()?.props.disabled, false, "writing the task enables the send");
    assert.equal(hint(), undefined, "the hint goes away with the missing task");
    await act(async () => { send()?.props.onClick?.(); });
    assert.deepEqual(sent, [{ content: "/idea-tree 研究钙钛矿带隙", command: undefined }],
      "the command and its task leave as one message");
  } finally {
    await act(async () => { view?.unmount(); });
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("the missing-task hint is written in the interface's language", () => {
  // The seeded token draws its initial state in a static render, so the two
  // locales can be compared without pressing anything. The English sentence
  // comes from en.ts and the Chinese one from zh.ts.
  const seeded = { command: "/idea-tree-team", nonce: 1, owner: "s1", text: "" };
  try {
    const zhMarkup = renderToStaticMarkup(render(false, { seededCommand: seeded, surfaceKey: "s1" }));
    assert.ok(zhMarkup.includes(TEXT.composer.ideaTreeTaskMissing), "the Chinese surface says what is missing");
    assert.match(zhMarkup, /补充研究任务/u);

    setLanguage("en");
    const enMarkup = renderToStaticMarkup(render(false, { seededCommand: seeded, surfaceKey: "s1" }));
    assert.ok(enMarkup.includes(EN.composer.ideaTreeTaskMissing), "the English surface says what is missing");
    assert.doesNotMatch(enMarkup, /研究/u, "the English interface does not print the Chinese hint");
  } finally {
    setLanguage("zh-CN");
  }
});

test("a seed belongs to the session that created it, not to the one opened next", async () => {
  // #1434: the parameters card seeds the command instead of sending it, and the
  // shell clears that seed in an effect — after the composer of the session
  // being opened has already mounted. So the composer itself has to ignore a
  // seed whose owner is another surface, in its initial state as well: a
  // sentence typed in one session must not arrive in the other one's input.
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { addEventListener() {}, removeEventListener() {} };
  const seed = { command: "/idea-tree-team", nonce: 1, owner: "session-b", text: "这是一个测试" };
  const element = (surfaceKey: string) => (
    <Composer
      attachments={[]}
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onClearAttachments={() => {}}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={() => true}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      running={false}
      seededCommand={seed}
      selectedModelId="m1"
      surfaceKey={surfaceKey}
      uploading={false}
    />
  );
  try {
    for (const [surfaceKey, expected] of [["session-a", ""], ["session-b", "这是一个测试"]] as const) {
      let view;
      await act(async () => { view = create(element(surfaceKey)); });
      try {
        const area = view.root.findByProps({ id: "composer-textarea" });
        assert.equal(area.props.value, expected,
          `the composer of ${surfaceKey} shows ${expected === "" ? "nothing" : "the sentence"} for a seed owned by session-b`);
        const drawn = view.root.findAllByType("span").some((node) => node.props.className === "composer-command");
        assert.equal(drawn, expected !== "", "the token is drawn with the sentence it belongs to, and nowhere else");
      } finally {
        await act(async () => { view.unmount(); });
      }
    }
  } finally {
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test("a pasted image joins the attachment route, and its empty default insertion is stopped", async () => {
  const uploaded: File[][] = [];
  let view;
  await act(async () => {
    view = create(composerElement({ onUpload: (files) => { uploaded.push(files); } }));
  });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    const event = pasteEvent([imageItem("shot.png")], "");
    await act(async () => {
      (area.props.onPaste as (given: unknown) => void)(event);
    });
    assert.equal(uploaded.length, 1, "the paste reaches the same upload path as the plus");
    assert.deepEqual(uploaded[0].map((file) => file.name), ["shot.png"]);
    // Chrome inserts nothing for an image-only clipboard; stopping the default
    // keeps the browser from trying.
    assert.equal(event.prevented, 1);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("pasting text stays a text paste: no attachment and no preventDefault", async () => {
  const uploaded: File[][] = [];
  let view;
  await act(async () => {
    view = create(composerElement({ onUpload: (files) => { uploaded.push(files); } }));
  });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    const event = pasteEvent([{ getAsFile: () => null, kind: "string", type: "text/plain" }], "一段文字");
    await act(async () => {
      (area.props.onPaste as (given: unknown) => void)(event);
    });
    assert.deepEqual(uploaded, []);
    assert.equal(event.prevented, 0, "the browser's own text insertion stays untouched");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a clipboard carrying text and an image uploads the image and still inserts the text", async () => {
  const uploaded: File[][] = [];
  let view;
  await act(async () => {
    view = create(composerElement({ onUpload: (files) => { uploaded.push(files); } }));
  });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    const event = pasteEvent(
      [{ getAsFile: () => null, kind: "string", type: "text/plain" }, imageItem("chart.png")],
      "看这张图",
    );
    await act(async () => {
      (area.props.onPaste as (given: unknown) => void)(event);
    });
    assert.deepEqual(uploaded.map((files) => files.map((file) => file.name)), [["chart.png"]]);
    // Both halves of the clipboard land: stopping the default here would drop
    // the sentence the user also copied.
    assert.equal(event.prevented, 0);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

// F35/F37: an `onlyIfEmpty` seed that finds the field already holding text is
// refused — and the refusal is reported, never silent: the shell owns the
// sentence the seed carried, and without the callback it would vanish with
// the dropped seed. The callback carries the sentence so the shell can put
// it back through its own restore path.
test("an onlyIfEmpty seed refused by existing text reports the seed it dropped", async () => {
  const refusals: { command?: string; origin?: "queue-recall"; text: string }[] = [];
  const element = (seededCommand?: { nonce: number; onlyIfEmpty?: boolean; origin?: "queue-recall"; owner: string; text: string }) => composerElement({
    onSeedRefused: (refused) => { refusals.push(refused); },
    seededCommand,
  });
  let view;
  await act(async () => { view = create(element()); });
  try {
    const area = view.root.findByProps({ id: "composer-textarea" });
    // The reader's own words win the field first — the same-tick keystroke
    // the shell's report cannot outrun.
    await act(async () => {
      await area.props.onChange({ target: { value: "读者正在写的句子" } });
    });
    assert.equal(area.props.value, "读者正在写的句子", "the reader's words are in the field");
    // The seed arrives after the keystrokes, as the recall's window does.
    await act(async () => {
      view.update(element({ nonce: 1, onlyIfEmpty: true, origin: "queue-recall", owner: "s1", text: "取回的排队句子" }));
    });
    assert.equal(view.root.findByProps({ id: "composer-textarea" }).props.value, "读者正在写的句子",
      "the refused seed did not replace the reader's words");
    assert.deepEqual(refusals.map((entry) => entry.text), ["取回的排队句子"],
      "the refusal carries the seed's sentence for the shell to restore (F37)");
    assert.equal(refusals[0]!.command, undefined, "a sentence-only seed refuses without a token");
    // The refusal travels whole (F41): `origin` is how the shell tells the
    // queue's own recall — whose sentence it will restore — from a skipped
    // send's back-fill, whose sentence belongs where it was written. A
    // composer that drops the field loses the gate's input, and the recall's
    // sentence is dropped a second time in the same tick.
    assert.equal(refusals[0]!.origin, "queue-recall",
      "the refusal carries the seed's origin for the shell's gate (F41)");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a send that cannot be pressed says why, in the order the reader can act on", () => {
  // #1840: the button's title was always 发送, so a disabled arrow explained
  // nothing. Read-only wins, then a connection that is not ready, then a model
  // that has not been chosen; the press itself and `canSend` are untouched.
  const titleOf = (markup: string) => /<button[^>]*send-button-icon[^>]*title="([^"]*)"/u.exec(markup)?.[1];

  const noModel = render(undefined, { selectedModelId: null });
  assert.equal(titleOf(noModel), TEXT.composer.sendNoModel, "no model: the title asks for one");

  const readOnly = render(undefined, { readOnlyReason: "已归档，只读" });
  assert.equal(titleOf(readOnly), "已归档，只读", "read-only: the session's own reason");

  const blocked = render(undefined, { jwBlocked: "连接未就绪" });
  assert.equal(titleOf(blocked), "连接未就绪", "not ready: the connection's reason");

  const both = render(undefined, { jwBlocked: "连接未就绪", readOnlyReason: "已归档，只读" });
  assert.equal(titleOf(both), "已归档，只读", "read-only outranks the connection");

  const withModel = render();
  assert.equal(titleOf(withModel), TEXT.composer.send, "an empty draft just says 发送");
});

test("a send that can be pressed carries no blocked reason, and a run keeps its own titles", async () => {
  let view: ReturnType<typeof create> | undefined;
  try {
    await act(async () => {
      view = create(composerElement());
    });
    const textarea = view!.root.findByType("textarea");
    await act(async () => textarea.props.onChange({ target: { value: "写一段话" } }));
    const send = view!.root.findAllByType("button")
      .find((node) => node.props["aria-label"] === TEXT.composer.send);
    assert.ok(send, "the send button is drawn");
    assert.equal(send!.props["title"], TEXT.composer.send, "a pressable send explains nothing");
    assert.equal(send!.props["disabled"], false, "and is enabled");
  } finally {
    if (view) await act(async () => view!.unmount());
  }

  // A run keeps one key of its own: 停止. The design draws no send key beside
  // it — a draft typed mid-run still joins the queue behind the run, by Enter,
  // so the key would be a second way to do what the composer already does.
  const running = render(true);
  assert.match(running, new RegExp(`title="${TEXT.composer.stopHint}"`, "u"), "the run's own hint");
  assert.match(running, /send-stop-icon[^>]*src="[^"]*send-inactive\.svg"/u, "the running stop button uses the supplied design asset");
  assert.match(running, /send-stop-button/u, "the supplied stop asset owns the running button background");
  assert.doesNotMatch(running, new RegExp(`aria-label="${TEXT.composer.send}"`, "u"),
    "no send key while a run is going");
  assert.doesNotMatch(running, new RegExp(`title="${TEXT.composer.sendNoModel}"`, "u"));
});

test("a globally disabled reviewer shows a disabled switch and says why", () => {
  const markup = renderToStaticMarkup(
    <SessionSettingsMenu
      automaticReviewEnabled
      onAutomaticReview={() => {}}
      onClose={() => {}}
      onRunReview={() => {}}
      reviewerEnabled={false}
    />,
  );
  assert.match(markup, new RegExp(TEXT.reviewer.unavailable));
  // The switch and the level row are both inert: this window cannot switch the
  // system-wide reviewer back on, so offering a working control would lie.
  const switchTag = markup.match(/<button[^>]*aria-label="自动审阅"[^>]*>/)?.[0] ?? "";
  assert.match(switchTag, /disabled/, "the auto-review switch must be inert while the reviewer is off");
  const enabled = renderToStaticMarkup(
    <SessionSettingsMenu
      automaticReviewEnabled
      onAutomaticReview={() => {}}
      onClose={() => {}}
      onRunReview={() => {}}
      reviewerEnabled
    />,
  );
  assert.doesNotMatch(enabled, new RegExp(TEXT.reviewer.unavailable));
});

test("the pen opens the sketchpad in an open conversation, and is not offered without one", () => {
  const pen = `aria-label="${TEXT.composer.sketch}"`;
  assert.ok(render(false, { sessionId: "s1", withClient: true }).includes(pen));
  assert.ok(!render(false, { withClient: true }).includes(pen), "the welcome page has no conversation to read into");
  assert.ok(!render(false, { sessionId: "s1" }).includes(pen));
  const attachment: Attachment = { file: new File(["x"], "board.png"), id: "a", name: "board.png", path: "board.png", size: 10, status: "uploaded" };
  assert.ok(render(false, { attachments: [attachment], sessionId: "s1", withClient: true }).includes(TEXT.attachment.readLabel("board.png")));
  assert.ok(!render(false, { attachments: [attachment] }).includes(TEXT.attachment.readLabel("board.png")));
});
