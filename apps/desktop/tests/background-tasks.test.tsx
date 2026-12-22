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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import type {
  BackgroundTaskAction,
  BackgroundTaskKind,
  BackgroundTaskView,
  WatchView,
} from "../src/api/background-tasks.js";
import {
  availableTaskActions,
  formatTaskTimeHM,
  groupPanelTasks,
  sessionBackgroundStatus,
  splitTranscriptTasks,
  targetStatusLabel,
  taskStatusLabel,
  watchRecordRows,
  watchSummaryText,
} from "../src/app/background-tasks.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { BackgroundTasksSection } from "../src/views/background/BackgroundTasks.js";
import { BackgroundTaskDetail, BackgroundTasksPanel, WatchDetail } from "../src/views/background/BackgroundTaskPanel.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

function task(
  over: Partial<BackgroundTaskView> & { id: string; kind: BackgroundTaskKind },
): BackgroundTaskView {
  return {
    title: `任务 ${over.id}`,
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    summary: "正在处理",
    actions: [],
    detailRef: { kind: over.kind, id: over.id },
    ...over,
  };
}

function watch(over: Partial<WatchView> & { id: string }): WatchView {
  return task({ kind: "watch", actions: ["pause", "stop"], ...over }) as WatchView;
}

function staticClient(): ApiClient {
  return new Proxy({} as ApiClient, {
    get: () => () => Promise.reject(new Error("no request is expected from a static render")),
  });
}

test("actions follow the server list and the capability boundary", () => {
  const everyAction: BackgroundTaskAction[] = ["pause", "resume", "stop"];
  assert.deepEqual(
    availableTaskActions(task({ id: "e", kind: "evolve", actions: everyAction })),
    ["stop"],
    "evolve has no pause/resume even if a payload names them",
  );
  assert.deepEqual(availableTaskActions(task({ id: "x", kind: "execution", actions: everyAction })), ["stop"]);
  assert.deepEqual(
    availableTaskActions(watch({ id: "w", status: "running", actions: ["pause", "stop"] })),
    ["pause", "stop"],
  );
  assert.deepEqual(
    availableTaskActions(watch({ id: "w", status: "paused", actions: ["pause", "resume", "stop"] })),
    ["resume", "stop"],
    "a paused task offers resume, not a second pause",
  );
  assert.deepEqual(
    availableTaskActions(task({ id: "i", kind: "idea", status: "paused", actions: everyAction })),
    ["resume", "stop"],
  );
  assert.deepEqual(
    availableTaskActions(task({ id: "none", kind: "idea", actions: [] })),
    [],
    "the client never guesses stop for a task whose server actions are empty",
  );
  assert.deepEqual(
    availableTaskActions(task({ id: "done", kind: "idea", status: "completed", actions: ["pause", "stop"] })),
    [],
    "ended tasks offer no controls",
  );
  assert.deepEqual(
    availableTaskActions(task({ id: "a", kind: "watch", actions: ["resume", "pause", "stop"] })),
    ["pause", "stop"],
    "running watch keeps only the actions the server declared",
  );
});

test("panel grouping puts blocked first, watches last among in-flight tasks, ended last", () => {
  const blocked = task({ id: "b", kind: "execution", status: "blocked" });
  const evolve = task({ id: "e", kind: "evolve", status: "running" });
  const pausedIdea = task({ id: "i", kind: "idea", status: "paused" });
  const runningWatch = watch({ id: "w", status: "running" });
  const done = task({ id: "d", kind: "execution", status: "completed" });
  const failed = task({ id: "f", kind: "execution", status: "failed" });
  const groups = groupPanelTasks([runningWatch, done, pausedIdea, blocked, evolve, failed]);
  assert.deepEqual(groups.blocked.map((row) => row.id), ["b"]);
  assert.deepEqual(groups.active.map((row) => row.id), ["i", "e", "w"], "non-watch order is kept; watch sorts after the work it watches");
  assert.deepEqual(groups.done.map((row) => row.id), ["d", "f"]);

  const split = splitTranscriptTasks([runningWatch, done, pausedIdea, blocked]);
  assert.deepEqual(split.active.map((row) => row.id), ["w", "i", "b"]);
  assert.deepEqual(split.completed.map((row) => row.id), ["d"]);
});

test("the sidebar state prefers running, then blocked, then paused", () => {
  assert.equal(sessionBackgroundStatus({ active: 2, blocked: 1, paused: 0 }), "running");
  assert.equal(sessionBackgroundStatus({ active: 1, blocked: 1, paused: 0 }), "blocked");
  assert.equal(sessionBackgroundStatus({ active: 1, blocked: 0, paused: 1 }), "paused");
  assert.equal(sessionBackgroundStatus({ active: 0, blocked: 0, paused: 0 }), undefined);
  assert.equal(sessionBackgroundStatus(undefined), undefined);
});

test("every running state — watches included — is named 运行中", () => {
  for (const kind of ["evolve", "idea", "execution", "watch"] as const) {
    assert.equal(taskStatusLabel("running"), TEXT.backgroundTasks.status.running);
    assert.ok(taskStatusLabel("running").includes("运行中"));
    assert.equal(task({ id: kind, kind }).kind, kind);
  }
  assert.equal(targetStatusLabel("missing"), "不存在");
  assert.equal(targetStatusLabel("succeeded"), "已完成");
  assert.equal(targetStatusLabel("custom_state"), "custom_state");
});

test("watch summaries use target status and deadline, never check counts", () => {
  const deadline = new Date(2026, 0, 1, 8, 30, 0).toISOString();
  assert.equal(formatTaskTimeHM(deadline), "08:30");
  assert.equal(
    watchSummaryText({ status: "running", target: { kind: "evolve_run", id: "r", status: "running" }, deadlineAt: deadline }),
    "目标运行中 · 最多等到 08:30",
  );
  assert.equal(
    watchSummaryText({ status: "paused", target: { kind: "evolve_run", id: "r", status: "running" }, deadlineAt: deadline }),
    "已暂停监视 · 最多等到 08:30",
  );
  assert.equal(
    watchSummaryText({ status: "running", summary: "服务端摘要", target: { kind: "evolve_run", id: "r" } }),
    "服务端摘要",
    "the server's own summary wins when present",
  );
  assert.equal(watchSummaryText({ status: "stopped" }), "已停止监视 · 不会再唤醒 Agent");

  const activeRows = watchRecordRows({ status: "running", startedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(activeRows.length, 1);
  assert.equal(activeRows[0]!.key, "created");
  const finished = new Date(2026, 0, 1, 9, 0, 0).toISOString();
  const terminalRows = watchRecordRows({
    status: "failed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: finished,
    finishReason: "timeout",
  });
  assert.deepEqual(terminalRows.map((row) => row.key), ["created", "finished"]);
  assert.match(terminalRows[1]!.text, /超过最长等待时间/);
  const allText = JSON.stringify(terminalRows);
  assert.doesNotMatch(allText, /已检查|下次|每 30 秒/u);
});

test("the transcript footer keeps active cards visible and folds ended ones behind a count", () => {
  const activeTasks = [
    task({ id: "e", kind: "evolve", title: "evolve 搜索：提高亲和力", status: "running", summary: "第 4/10 代 · 最好 0.842", actions: ["stop"], progress: { current: 4, total: 10 } }),
    task({ id: "i", kind: "idea", title: "Idea 研究", status: "paused", summary: "生成假设 · 12.3k tokens", actions: ["resume", "stop"] }),
    task({ id: "w", kind: "watch", title: "等待 evolve 结束", status: "running", summary: "目标运行中 · 最多等到 10:00", actions: ["pause", "stop"] }),
    task({ id: "c", kind: "execution", title: "已完成的命令", status: "completed", summary: "done" }),
    task({ id: "f", kind: "execution", title: "失败的命令", status: "failed", summary: "failed" }),
  ];
  const markup = renderToStaticMarkup(
    <BackgroundTasksSection
      client={staticClient()}
      onAction={() => {}}
      onOpenTask={() => {}}
      sessionId="s1"
      tasks={activeTasks}
    />,
  );
  assert.ok(markup.includes(TEXT.backgroundTasks.title));
  assert.ok(markup.includes("evolve 搜索：提高亲和力"));
  assert.ok(markup.includes("Idea 研究"));
  assert.ok(markup.includes("等待 evolve 结束"));
  assert.ok(!markup.includes("已完成的命令"), "completed cards start folded");
  assert.ok(!markup.includes("失败的命令"));
  assert.ok(markup.includes("已完成 / 已结束 2"));
  assert.ok(markup.includes("3 个进行中"));
  // Distinct kind marks and status pills.
  for (const kind of ["evolve", "idea", "watch"]) {
    assert.ok(markup.includes(`bg-kind-icon is-${kind}`), `${kind} icon is missing`);
  }
  assert.match(markup, /bg-status is-running[^>]*>.*运行中/su);
  assert.ok(markup.includes("已暂停"));
  // Capability rule on the cards: evolve only stops, idea paused resumes, watch pauses.
  assert.match(markup, /aria-label="停止「evolve 搜索：提高亲和力」"/u);
  assert.doesNotMatch(markup, /aria-label="暂停「evolve 搜索：提高亲和力」"/u);
  assert.match(markup, /aria-label="继续「Idea 研究」"/u);
  assert.match(markup, /aria-label="暂停「等待 evolve 结束」"/u);
  // Phase one has no check counts anywhere on the watch card.
  assert.doesNotMatch(markup, /已检查|下次检查|立即检查/u);
});

test("all four kind icons are distinct and labelled by kind, with watch never called 监视中", () => {
  const tasks = (["evolve", "idea", "execution", "watch"] as const).map((kind) =>
    task({
      id: kind,
      kind,
      title: `T-${kind}`,
      status: "running",
      summary: kind === "watch" ? "目标运行中 · 最多等到 10:00" : "运行",
      actions: kind === "idea" || kind === "watch" ? ["pause", "stop"] : ["stop"],
    }),
  );
  const markup = renderToStaticMarkup(
    <BackgroundTasksSection client={staticClient()} onAction={() => {}} onOpenTask={() => {}} sessionId="s1" tasks={tasks} />,
  );
  for (const kind of ["evolve", "idea", "execution", "watch"]) {
    assert.ok(markup.includes(`bg-kind-icon is-${kind}`));
  }
  assert.doesNotMatch(markup, /监视中|等待中/u);
});

test("clicking a card expands inline detail; actions do not toggle it", async () => {
  const actions: Array<{ id: string; action: BackgroundTaskAction }> = [];
  const opened: string[] = [];
  const tasks = [
    task({ id: "e", kind: "evolve", title: "evolve 搜索", status: "running", summary: "第 4/10 代", progress: { percent: 40 }, actions: ["stop"], target: { kind: "evolve_run", id: "e", title: "提高亲和力", status: "running" } }),
  ];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <BackgroundTasksSection
        client={staticClient()}
        onAction={(clicked, action) => { actions.push({ id: clicked.id, action }); }}
        onOpenTask={(clicked) => { opened.push(clicked.id); }}
        sessionId="s1"
        tasks={tasks}
      />,
    );
  });
  assert.ok(!JSON.stringify(view.toJSON()).includes("在右栏打开"));

  const toggle = () => view.root.findAll((node) => node.type === "button" && node.props.className === "bg-card-toggle")[0]!;
  await act(async () => { toggle().props.onClick(); });
  const expanded = JSON.stringify(view.toJSON());
  assert.ok(expanded.includes("在右栏打开"));
  assert.ok(expanded.includes("提高亲和力"));
  assert.ok(expanded.includes("第 4/10 代"));

  // Pressing the inline stop action must not collapse the card.
  const stop = view.root.findAll((node) => node.type === "button" && node.props["aria-label"] === "停止「evolve 搜索」")
    .find((node) => String(node.props.className).includes("bg-btn"))!;
  await act(async () => { stop.props.onClick({ stopPropagation() {} }); });
  assert.deepEqual(actions, [{ id: "e", action: "stop" }]);
  assert.ok(JSON.stringify(view.toJSON()).includes("在右栏打开"), "action press keeps the inline detail open");

  const open = view.root.findAll((node) => node.type === "button" && node.children.includes("在右栏打开"))[0]!;
  await act(async () => { open.props.onClick(); });
  assert.deepEqual(opened, ["e"]);

  // Clicking the toggle again collapses it.
  await act(async () => { toggle().props.onClick(); });
  assert.ok(!JSON.stringify(view.toJSON()).includes("在右栏打开"));
  await act(async () => { view.unmount(); });
});

test("idea inline detail shows the phase and token count supplied by the live research", async () => {
  const tasks = [
    task({ id: "idea-1", kind: "idea", title: "Idea 研究", status: "running", summary: "生成假设", actions: ["pause", "stop"] }),
  ];
  const extras = new Map([["idea:idea-1", { phase: "检索证据", tokens: 9_800, tokensKnown: true }]]);
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <BackgroundTasksSection
        client={staticClient()}
        extras={extras}
        onAction={() => {}}
        onOpenTask={() => {}}
        sessionId="s1"
        tasks={tasks}
      />,
    );
  });
  const toggle = view.root.findAll((node) => node.type === "button" && node.props.className === "bg-card-toggle")[0]!;
  await act(async () => { toggle.props.onClick(); });
  const expanded = JSON.stringify(view.toJSON());
  assert.ok(expanded.includes("当前阶段"));
  assert.ok(expanded.includes("检索证据"));
  assert.ok(expanded.includes("Token 用量"));
  assert.ok(expanded.includes("9.8k"));
  await act(async () => { view.unmount(); });
});

test("watch inline detail reads the watch record and shows only creation/terminal info", async () => {
  const deadline = new Date(2026, 0, 1, 10, 0, 0).toISOString();
  const detail: WatchView = {
    ...watch({ id: "w1", title: "等待 evolve 结束", status: "completed", summary: "", actions: [], lastStatus: "completed" }),
    deadlineAt: deadline,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:05:00.000Z",
    finishReason: "completed",
    target: { kind: "evolve_run", id: "r1", title: "提高亲和力", status: "completed" },
  };
  const client = {
    request: async (path: string) => {
      assert.equal(path, "/api/sessions/s1/watches/w1");
      return detail;
    },
  } as unknown as ApiClient;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <BackgroundTasksSection
        client={client}
        onAction={() => {}}
        onOpenTask={() => {}}
        sessionId="s1"
        tasks={[detail]}
      />,
    );
  });
  // Completed tasks are folded; open the fold, then expand the card.
  const fold = view.root.findAll((node) => node.type === "button" && node.props.className === "bg-completed-toggle")[0]!;
  await act(async () => { fold.props.onClick(); });
  const toggle = view.root.findAll((node) => node.type === "button" && node.props.className === "bg-card-toggle")[0]!;
  await act(async () => {
    toggle.props.onClick();
    for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
  });
  const markup = JSON.stringify(view.toJSON());
  assert.ok(markup.includes("监视记录"));
  assert.ok(markup.includes("提高亲和力"));
  assert.ok(markup.includes("10:00"));
  assert.ok(markup.includes("开始监视"));
  assert.ok(markup.includes("监视结束"));
  assert.ok(markup.includes("目标已结束"));
  assert.doesNotMatch(markup, /已检查|下次检查|每 30 秒/u);
  await act(async () => { view.unmount(); });
});

test("the panel list groups blocked, in-flight and ended tasks and offers the same actions", async () => {
  const tasks = [
    task({ id: "b", kind: "execution", title: "需要授权的命令", status: "blocked", actions: ["stop"] }),
    task({ id: "e", kind: "evolve", title: "evolve 搜索", status: "running", actions: ["pause", "stop"] }),
    watch({ id: "w", title: "监视任务", status: "running", actions: ["pause", "stop"] }),
    task({ id: "d", kind: "execution", title: "完成的命令", status: "completed" }),
  ];
  const opened: string[] = [];
  const handled: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <BackgroundTasksPanel
        onAction={(clicked, action) => { handled.push(`${clicked.id}:${action}`); }}
        onOpenTask={(clicked) => { opened.push(clicked.id); }}
        tasks={tasks}
      />,
    );
  });
  const markup = JSON.stringify(view.toJSON());
  assert.ok(markup.includes("需要处理 · 1"));
  assert.ok(markup.includes("有 1 个任务等待你的授权才能继续"));
  assert.ok(markup.includes("进行中 · 2"));
  assert.ok(markup.includes("已完成 / 已结束 · 1"));
  assert.ok(markup.indexOf("evolve 搜索") < markup.indexOf("监视任务"), "watch sorts after active work");
  // Capability: evolve only has stop; watch has pause and stop; no pause for evolve.
  assert.ok(markup.includes("停止「evolve 搜索」"));
  assert.ok(!markup.includes("暂停「evolve 搜索」"));
  assert.ok(markup.includes("暂停「监视任务」"));

  const evolveRow = view.root.findAll((node) => node.type === "button" && node.props["aria-label"] === "查看任务「evolve 搜索」")[0]!;
  await act(async () => { evolveRow.props.onClick(); });
  assert.deepEqual(opened, ["e"]);
  const stop = view.root.findAll((node) => node.type === "button" && node.props["aria-label"] === "停止「evolve 搜索」")[0]!;
  await act(async () => { stop.props.onClick({ stopPropagation() {} }); });
  assert.deepEqual(handled, ["e:stop"]);
  await act(async () => { view.unmount(); });

  const empty = renderToStaticMarkup(
    <BackgroundTasksPanel onAction={() => {}} onOpenTask={() => {}} tasks={[]} />,
  );
  assert.ok(empty.includes(TEXT.backgroundTasks.panel.empty));
  assert.ok(empty.includes(TEXT.backgroundTasks.panel.emptyHint));
});

test("watch detail shows status, start, deadline, last status and terminal reason without a check timeline", async () => {
  const deadline = new Date(2026, 0, 1, 10, 0, 0).toISOString();
  const detail: WatchView = {
    ...watch({ id: "w1", title: "等待 evolve 结束", status: "failed", summary: "", actions: [], lastStatus: "running" }),
    deadlineAt: deadline,
    createdAt: new Date(2026, 0, 1, 9, 0, 0).toISOString(),
    finishedAt: new Date(2026, 0, 1, 10, 0, 0).toISOString(),
    finishReason: "timeout",
    target: { kind: "evolve_run", id: "r1", title: "提高亲和力", status: "running" },
  };
  const client = {
    request: async (path: string) => {
      assert.equal(path, "/api/sessions/s1/watches/w1");
      return detail;
    },
  } as unknown as ApiClient;
  const calls: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <WatchDetail
        client={client}
        onAction={(clicked, action) => { calls.push(`${clicked.id}:${action}`); }}
        onBack={() => { calls.push("back"); }}
        sessionId="s1"
        task={detail}
      />,
    );
  });
  await act(async () => {
    for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
  });
  const markup = JSON.stringify(view.toJSON());
  assert.ok(markup.includes("最多等到"));
  assert.ok(markup.includes("10:00"));
  assert.ok(markup.includes("09:00"));
  assert.ok(markup.includes("超过最长等待时间"));
  assert.ok(markup.includes("监视记录"));
  assert.ok(markup.includes("第一期事件驱动"));
  assert.doesNotMatch(markup, /已检查|下次检查|每次检查/u);
  const back = view.root.findAll((node) => node.type === "button" && String(node.props.className).includes("bg-back-btn"))[0]!;
  await act(async () => { back.props.onClick(); });
  assert.ok(calls.includes("back"));
  await act(async () => { view.unmount(); });

  // A paused watch offers resume and stop, never a second pause.
  const paused = watch({ id: "w2", title: "暂停的监视", status: "paused", actions: ["pause", "resume", "stop"] });
  const pausedClient = {
    request: async () => ({ ...paused, deadlineAt: deadline, createdAt: new Date(2026, 0, 1, 9, 0, 0).toISOString() }),
  } as unknown as ApiClient;
  const pausedMarkup = renderToStaticMarkup(
    <WatchDetail client={pausedClient} onAction={() => {}} onBack={() => {}} sessionId="s1" task={paused} />,
  );
  assert.ok(pausedMarkup.includes("继续「暂停的监视」"));
  assert.ok(pausedMarkup.includes("停止「暂停的监视」"));
  assert.ok(!pausedMarkup.includes("暂停「暂停的监视」"));
  assert.ok(!pausedMarkup.includes("已检查"));
});

test("execution detail shows last state, summary, target and stop", () => {
  const execution = task({
    id: "x1",
    kind: "execution",
    title: "python train.py",
    status: "running",
    summary: "epoch 12/30",
    actions: ["stop"],
    target: { kind: "execution", id: "x1", title: "train.py", status: "running" },
  });
  const markup = renderToStaticMarkup(
    <BackgroundTaskDetail onAction={() => {}} onBack={() => {}} task={execution} />,
  );
  assert.ok(markup.includes("python train.py"));
  assert.ok(markup.includes("最后状态"));
  assert.ok(markup.includes("epoch 12/30"));
  assert.ok(markup.includes("停止「python train.py」"));
  assert.ok(!markup.includes("暂停「python train.py」"));
  assert.ok(markup.includes("返回后台任务"));
});

test("English labels render through the same TEXT proxy", () => {
  const previous = getLanguage();
  setLanguage("en");
  try {
    assert.equal(taskStatusLabel("running"), "Running");
    assert.ok(watchSummaryText({ status: "stopped" }).includes("not be woken"));
    const markup = renderToStaticMarkup(
      <BackgroundTaskDetail
        onAction={() => {}}
        onBack={() => {}}
        task={task({ id: "x", kind: "execution", title: "job", actions: ["stop"] })}
      />,
    );
    assert.ok(markup.includes("Stop"));
    assert.ok(markup.includes("Back to background tasks"));
  } finally {
    setLanguage(previous);
  }
});

test("the footer header folds and unfolds every background task card", async () => {
  const tasks = [
    task({ id: "e", kind: "evolve", title: "evolve 搜索", status: "running", actions: ["stop"] }),
    task({ id: "d", kind: "execution", title: "已结束的命令", status: "completed" }),
  ];
  const markup = renderToStaticMarkup(
    <BackgroundTasksSection client={staticClient()} onAction={() => {}} onOpenTask={() => {}} sessionId="s1" tasks={tasks} />,
  );
  assert.doesNotMatch(markup, /统一收入|右栏「任务」/u, "the old panel hint is gone");

  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <BackgroundTasksSection client={staticClient()} onAction={() => {}} onOpenTask={() => {}} sessionId="s1" tasks={tasks} />,
    );
  });
  const cards = () => view.root.findAll((node) => node.type === "div" && String(node.props.className).includes("bg-cards"));
  const head = () => view.root.findAll((node) => node.type === "button" && String(node.props.className).includes("bg-section-head"))[0]!;
  assert.equal(cards().length, 1, "active cards start visible");
  assert.equal(head().props["aria-expanded"], true);
  await act(async () => { head().props.onClick(); });
  assert.equal(cards().length, 0, "collapsing hides the cards");
  assert.equal(head().props["aria-expanded"], false);
  await act(async () => { head().props.onClick(); });
  assert.equal(cards().length, 1, "unfolding restores the cards");
  assert.equal(head().props["aria-expanded"], true);
  await act(async () => { view.unmount(); });
});
