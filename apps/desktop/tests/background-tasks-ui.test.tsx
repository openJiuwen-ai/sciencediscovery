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
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import type { BackgroundTaskKind, BackgroundTaskView } from "../src/api/background-tasks.js";
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { displayTaskTitle } from "../src/app/background-tasks.js";
import type { BackgroundTaskActionResult } from "../src/app/use-background-tasks.js";
import { emptyRunStream } from "../src/run-stream/model.js";
import { TEXT } from "../src/text.js";
import { Conversation } from "../src/views/Conversation.js";
import { CopyButton } from "../src/views/CopyButton.js";
import { SessionBar } from "../src/views/SessionBar.js";
import { Sidebar } from "../src/views/Sidebar.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const barActions = { renameSession: async () => {} } as unknown as WorkspaceActions;
const staticClient = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

function detail(over: Partial<SessionDetail> = {}): SessionDetail {
  return {
    createdAt: "2026-10-01T09:30:00.000Z",
    id: "session-1",
    messages: [],
    projectId: "project-1",
    title: "后台任务会话",
    updatedAt: "2026-10-01T09:30:00.000Z",
    ...over,
  } as SessionDetail;
}

function task(
  over: Partial<BackgroundTaskView> & { id: string; kind: BackgroundTaskKind },
): BackgroundTaskView {
  return {
    title: `任务 ${over.id}`,
    status: "running",
    startedAt: "2026-01-01T09:00:00.000Z",
    summary: "正在处理",
    actions: [],
    detailRef: { kind: over.kind, id: over.id },
    ...over,
  };
}

const runningEvolve = task({
  actions: ["stop"],
  elapsedMs: 5_000,
  id: "e1",
  kind: "evolve",
  status: "running",
  summary: "generation 3 · tokens 1200",
  title: "提升催化剂稳定性",
});

const queuedExecution = task({
  actions: ["stop"],
  command: "echo queued",
  id: "q1",
  kind: "execution",
  status: "queued",
  startedAt: undefined,
  summary: "state queued",
  title: "Execution q1",
});

const stoppedPreStart = task({
  actions: [],
  finishedAt: "2026-01-01T09:00:05.000Z",
  id: "s1",
  kind: "execution",
  startedAt: undefined,
  status: "stopped",
  summary: "state cancelled · outcome cancelled",
  title: "Execution s1",
});

const pausedIdea = task({
  actions: ["stop"],
  elapsedMs: 65_000,
  id: "i1",
  kind: "idea",
  progress: { current: 1, total: 4, percent: 25 },
  status: "paused",
  summary: "phase ideate · tokens 3000",
  title: "生成假设研究",
});

const completedExecution = task({
  actions: [],
  elapsedMs: 12_000,
  finishedAt: "2026-01-01T09:00:12.000Z",
  id: "x1",
  kind: "execution",
  status: "completed",
  summary: "state completed · outcome succeeded · exit 0",
  title: "Execution x1",
});

const failedExecution = task({
  actions: [],
  elapsedMs: 3_000,
  finishedAt: "2026-01-01T09:00:03.000Z",
  id: "x2",
  kind: "execution",
  status: "failed",
  summary: "state failed · outcome command-failed · exit 1",
  title: "Execution x2",
});

function renderBar(tasks: readonly BackgroundTaskView[]): string {
  return renderToStaticMarkup(
    <SessionBar
      actions={barActions}
      backgroundTasks={{ onStop: async () => ({ ok: true }), sessionId: "session-1", tasks }}
      detail={detail()}
      onToggleWorkspace={() => {}}
      workspaceOpen
    />,
  );
}

async function mountBar(
  tasks: readonly BackgroundTaskView[],
  onStop: (kind: BackgroundTaskKind, id: string) => Promise<BackgroundTaskActionResult> =
    async () => ({ ok: true }),
  pending?: ReadonlySet<string>,
): Promise<ReactTestRenderer> {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <SessionBar
        actions={barActions}
        backgroundTasks={{ onStop, ...(pending === undefined ? {} : { pending }), sessionId: "session-1", tasks }}
        detail={detail()}
        onToggleWorkspace={() => {}}
        workspaceOpen
      />,
    );
  });
  return view;
}

function text(node: ReactTestInstance | string): string {
  if (typeof node === "string") return node;
  return node.children.map((child) => text(child)).join("");
}

function byClass(view: ReactTestRenderer, className: string): ReactTestInstance[] {
  return view.root.findAll((node) =>
    typeof node.type === "string" && String(node.props.className ?? "").split(/\s+/u).includes(className));
}

function oneByClass(view: ReactTestRenderer, className: string): ReactTestInstance {
  const found = byClass(view, className)[0];
  assert.ok(found, `no element with class ${className}`);
  return found;
}

function rowByKey(view: ReactTestRenderer, key: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.props["data-task-key"] === key)[0];
  assert.ok(found, `no row for ${key}`);
  return found;
}

async function openPopover(view: ReactTestRenderer): Promise<void> {
  await act(async () => {
    oneByClass(view, "background-tasks-entry").props.onClick();
  });
}

async function click(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onClick();
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  });
}

test("the header entry shows the visible task count and never shows zero", () => {
  const empty = renderBar([]);
  assert.doesNotMatch(empty, /background-tasks-entry/u);
  assert.ok(!empty.includes("0 个后台任务"));

  const one = renderBar([runningEvolve]);
  assert.ok(one.includes("background-tasks-entry"));
  assert.ok(one.includes(TEXT.backgroundTasks.entry(1)));
  assert.ok(one.includes(`aria-label="${TEXT.backgroundTasks.entryAria(1)}"`));
  assert.ok(one.includes('aria-expanded="false"'));

  const two = renderBar([runningEvolve, completedExecution]);
  assert.ok(two.includes(TEXT.backgroundTasks.entry(2)));
  assert.ok(!two.includes(TEXT.backgroundTasks.entry(0)));
});

test("the popover groups active and ended rows, and expands one row in place", async () => {
  const view = await mountBar([completedExecution, runningEvolve, failedExecution, pausedIdea]);
  try {
    await openPopover(view);
    const popover = oneByClass(view, "background-tasks-popover");
    const body = text(popover);
    assert.ok(body.includes(TEXT.backgroundTasks.activeGroup(2)));
    assert.ok(body.includes(TEXT.backgroundTasks.endedGroup(2)));
    assert.ok(body.includes("提升催化剂稳定性"));
    assert.ok(body.includes("生成假设研究"));
    assert.ok(!body.includes(displayTaskTitle(completedExecution)), "the settled group starts folded while a job is live");
    await click(oneByClass(view, "background-tasks-group-toggle"));
    const openedBody = text(oneByClass(view, "background-tasks-popover"));
    assert.ok(openedBody.includes(displayTaskTitle(completedExecution)));
    assert.ok(openedBody.includes(displayTaskTitle(failedExecution)));
    assert.ok(body.includes("5 秒"), "active rows show elapsed time");
    assert.ok(openedBody.includes("12 秒"));
    assert.equal(text(oneByClass(view, "background-tasks-entry")), TEXT.backgroundTasks.entry(4));

    // Status marks and stop-only controls: active rows can stop, ended rows cannot.
    for (const status of ["running", "paused", "completed", "failed"]) {
      assert.ok(view.root.findAll((node) => String(node.props.className ?? "").includes(`background-task-status-mark is-${status}`)).length > 0);
    }
    assert.equal(byClass(view, "background-task-stop").length, 2);
    // Screen readers get the kind, status and time without relying on hover.
    const described = view.root.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-expand"));
    assert.ok(described.length > 0);
    for (const button of described) {
      const id = String(button.props["aria-describedby"] ?? "");
      assert.ok(id !== "", "the expand control points at a hidden summary");
      const summary = view.root.findAll((node) => node.props.id === id);
      assert.equal(summary.length, 1);
      assert.ok(String(summary[0]!.props.className).includes("sr-only"));
    }

    const endedRow = rowByKey(view, "execution:x1");
    assert.equal(endedRow.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-stop")).length, 0);

    // Expand the paused Idea Tree row: details, progress and copy live under it.
    const ideaRow = rowByKey(view, "idea:i1");
    assert.equal(ideaRow.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("background-task-detail")).length, 0);
    await click(ideaRow.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-expand"))[0]!);
    const expanded = rowByKey(view, "idea:i1");
    const detailText = text(expanded);
    assert.ok(detailText.includes("生成假设研究"));
    assert.ok(detailText.includes("phase ideate · tokens 3000"));
    assert.ok(detailText.includes("1 / 4 · 25%"));
    const copy = expanded.findByType(CopyButton);
    assert.match(String(copy.props.content), /phase ideate · tokens 3000/u);
    assert.equal(copy.props.label, TEXT.backgroundTasks.detail.copy);

    await click(expanded.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-expand"))[0]!);
    assert.equal(
      rowByKey(view, "idea:i1").findAll((node) => typeof node.props.className === "string" && node.props.className.includes("background-task-detail")).length,
      0,
    );
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a queued task renders as queued without a running spinner or elapsed timer and keeps stop", async () => {
  const onlyQueued = await mountBar([queuedExecution]);
  try {
    assert.equal(onlyQueued.root.findAll((node) => String(node.props.className ?? "").includes("background-tasks-entry-spinner")).length, 0,
      "a queued-only entry is not a running spinner");
    assert.ok(byClass(onlyQueued, "background-tasks-entry-queued").length > 0);
    await openPopover(onlyQueued);
    const row = rowByKey(onlyQueued, "execution:q1");
    assert.ok(String(row.props.className).includes("is-queued"));
    assert.ok(text(row).includes(TEXT.backgroundTasks.status.queued));
    assert.equal(row.findAll((node) => String(node.props.className ?? "").includes("background-task-elapsed")).length, 0,
      "queued rows do not grow an elapsed timer");
    assert.equal(row.findAll((node) => String(node.props.className ?? "").includes("background-task-dot")).length, 0,
      "queued rows do not draw the running dot");
    assert.equal(row.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-stop")).length, 1,
      "queued rows keep the stop action");
  } finally {
    await act(async () => { onlyQueued.unmount(); });
  }

  const mixed = await mountBar([runningEvolve, queuedExecution]);
  try {
    assert.ok(byClass(mixed, "background-tasks-entry-spinner").length > 0,
      "a running task still drives the entry spinner");
    await openPopover(mixed);
    const queuedRow = rowByKey(mixed, "execution:q1");
    assert.ok(String(queuedRow.props.className).includes("is-queued"));
    assert.ok(text(queuedRow).includes(TEXT.backgroundTasks.status.queued));
    assert.equal(queuedRow.findAll((node) => String(node.props.className ?? "").includes("background-task-elapsed")).length, 0);
    assert.equal(queuedRow.findAll((node) => String(node.props.className ?? "").includes("background-task-stop")).length, 1);
    const runningRow = rowByKey(mixed, "evolve:e1");
    assert.ok(text(runningRow).includes(TEXT.backgroundTasks.status.running));
    assert.ok(runningRow.findAll((node) => String(node.props.className ?? "").includes("background-task-elapsed")).length > 0);
  } finally {
    await act(async () => { mixed.unmount(); });
  }
});

test("a stopped pre-start task renders without a fabricated start or elapsed timer", async () => {
  const view = await mountBar([stoppedPreStart]);
  try {
    await openPopover(view);
    const row = rowByKey(view, "execution:s1");
    assert.ok(String(row.props.className).includes("is-stopped"));
    assert.equal(row.findAll((node) => String(node.props.className ?? "").includes("background-task-elapsed")).length, 0);
    const expand = row.findAll((node) => node.type === "button" && String(node.props.className ?? "").includes("background-task-expand"))[0]!;
    await click(expand);
    const expanded = rowByKey(view, "execution:s1");
    assert.ok(text(expanded).includes("state cancelled · outcome cancelled"));
    assert.equal(expanded.findAll((node) => String(node.props.className ?? "").includes("background-task-elapsed")).length, 0);
    assert.equal(expanded.findAll((node) => String(node.props.className ?? "").includes("background-task-detail-meta")).length, 0);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("stopping uses a two-press confirmation and calls the API once", async () => {
  const calls: Array<[string, string]> = [];
  const view = await mountBar([runningEvolve], async (kind, id) => {
    calls.push([kind, id]);
    return { ok: true };
  });
  try {
    await openPopover(view);
    const stopButton = () => rowByKey(view, "evolve:e1").findAll((node) =>
      node.type === "button" && String(node.props.className ?? "").includes("background-task-stop"))[0]!;
    await click(stopButton());
    assert.deepEqual(calls, [], "the first press only arms the control");
    assert.ok(String(stopButton().props.className).includes("is-armed"));
    assert.ok(text(stopButton()).includes(TEXT.backgroundTasks.actions.confirmStop));
    await click(stopButton());
    assert.deepEqual(calls, [["evolve", "e1"]]);
    assert.equal(byClass(view, "background-task-error").length, 0);
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("a refused stop shows the server's explanation on the row", async () => {
  const view = await mountBar([runningEvolve], async () => ({ error: "服务拒绝停止", ok: false }));
  try {
    await openPopover(view);
    const stopButton = rowByKey(view, "evolve:e1").findAll((node) =>
      node.type === "button" && String(node.props.className ?? "").includes("background-task-stop"))[0]!;
    await click(stopButton);
    await click(stopButton);
    const error = oneByClass(view, "background-task-error");
    assert.ok(text(error).includes("服务拒绝停止"));
    assert.equal(error.props.role, "alert");
  } finally {
    await act(async () => { view.unmount(); });
  }
});

test("clearing ended rows hides them locally, keeps active rows, and shows the empty state", async () => {
  const view = await mountBar([runningEvolve, completedExecution]);
  try {
    await openPopover(view);
    await click(oneByClass(view, "background-tasks-group-toggle"));
    assert.ok(text(oneByClass(view, "background-tasks-popover")).includes(displayTaskTitle(completedExecution)));
    await click(oneByClass(view, "background-tasks-clear"));
    const afterClear = rowByKey(view, "evolve:e1");
    assert.ok(text(afterClear).includes("提升催化剂稳定性"));
    assert.equal(view.root.findAll((node) => node.props["data-task-key"] === "execution:x1").length, 0);
    assert.equal(text(oneByClass(view, "background-tasks-entry")), TEXT.backgroundTasks.entry(1));
  } finally {
    await act(async () => { view.unmount(); });
  }

  const onlyEnded = await mountBar([completedExecution]);
  try {
    await openPopover(onlyEnded);
    await click(oneByClass(onlyEnded, "background-tasks-clear"));
    assert.equal(onlyEnded.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("background-tasks-entry")).length, 0,
      "clearing the last visible tasks removes the header entry entirely");
    assert.equal(onlyEnded.root.findAll((node) => typeof node.props.className === "string" && node.props.className.includes("background-tasks-popover")).length, 0);
  } finally {
    await act(async () => { onlyEnded.unmount(); });
  }
});

function wakeMessage(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    content: "",
    createdAt: "2026-01-01T00:05:00.000Z",
    id: "wake-1",
    kind: "wake_notice",
    role: "user",
    ...over,
  };
}

function renderConversation(messages: ChatMessage[]): string {
  return renderToStaticMarkup(
    <Conversation
      client={staticClient}
      detail={detail({ messages })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
}

test("a wake notice carrying background records renders the 后台任务通知 system row", () => {
  const record = {
    agentId: "main",
    kind: "background" as const,
    message: "Background task Idea Tree research i1 finished with status completed. Read it with get_idea_research and report to the user.",
    sourceId: "i1",
  };
  const message = wakeMessage({
    runtimeNotice: {
      backgrounds: 1,
      executions: 0,
      prompt: "MODEL-ONLY-PROMPT",
      records: [record],
      timers: 0,
    },
  });
  const markup = renderConversation([message]);
  assert.ok(markup.includes(TEXT.backgroundTasks.notice.title));
  assert.ok(markup.includes(TEXT.backgroundTasks.notice.finished));
  assert.ok(markup.includes("is-background-notice"));
  assert.ok(!markup.includes("get_idea_research"), "the internal tool instruction stays hidden");
  assert.ok(!markup.includes("get_evolve_run"), "the internal tool instruction stays hidden");
  assert.ok(!markup.includes("report to the user"), "the model-facing instruction stays hidden");
  assert.ok(!markup.includes(record.message), "the background record's model text is not rendered");
  assert.ok(!markup.includes("MODEL-ONLY-PROMPT"), "the model-facing prompt stays hidden");

  const fallback = renderConversation([wakeMessage({
    runtimeNotice: {
      backgrounds: 1,
      executions: 0,
      prompt: "",
      records: [{ agentId: "main", kind: "background", sourceId: "i2" }],
      timers: 0,
    },
  })]);
  assert.ok(fallback.includes(TEXT.backgroundTasks.notice.finished));
});

test("interruption notices keep their behavior, and generic wakes stay hidden", () => {
  const interrupted = wakeMessage({
    id: "wake-interrupted",
    runtimeNotice: {
      backgrounds: 1,
      executions: 0,
      prompt: "MODEL-PROMPT",
      records: [{ agentId: "main", kind: "background", message: "后台任务已结束。", sourceId: "r1" }],
      timers: 0,
      wakeAfterRunId: "run-a",
      wakeAttempt: 2,
    },
  });
  const both = renderConversation([interrupted]);
  assert.ok(both.includes(TEXT.conversation.interruptedResume(2)));
  assert.ok(both.includes(TEXT.conversation.interruptedRun("run-a")));
  assert.ok(both.includes(TEXT.backgroundTasks.notice.title));
  assert.ok(both.includes(TEXT.backgroundTasks.notice.finished));
  assert.ok(!both.includes("MODEL-PROMPT"));

  const interruptionOnly = renderConversation([wakeMessage({
    id: "wake-interruption-only",
    runtimeNotice: {
      executions: 1,
      prompt: "MODEL-PROMPT",
      records: [{ agentId: "main", kind: "execution", sourceId: "exec-1" }],
      timers: 0,
      wakeAfterRunId: "run-b",
      wakeAttempt: 3,
    },
  })]);
  assert.ok(interruptionOnly.includes(TEXT.conversation.interruptedResume(3)));
  assert.ok(interruptionOnly.includes(TEXT.conversation.interruptedRun("run-b")));
  assert.ok(!interruptionOnly.includes("is-background-notice"));
  assert.ok(!interruptionOnly.includes(TEXT.backgroundTasks.notice.title));

  const generic = renderConversation([wakeMessage({ content: "GENERIC-WAKE-BODY", id: "wake-plain" })]);
  assert.ok(!generic.includes("GENERIC-WAKE-BODY"));
  assert.ok(!generic.includes(TEXT.backgroundTasks.notice.title));
});

function sidebarSession(id: string, title: string, background?: { active: number; blocked: number; paused: number; queued?: number }) {
  return {
    background,
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    projectId: "inbox",
    title,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as never;
}

function renderSidebar(over: Partial<Parameters<typeof Sidebar>[0]> = {}): string {
  return renderToStaticMarkup(
    <Sidebar actions={{ openSession: async () => {} } as unknown as WorkspaceActions} projects={[]} recent={[]} resize={sidebarResize()} sessionsByProject={{}} {...over} />,
  );
}

test("sidebar rows show each session's background state with blocked over running over paused", () => {
  const blocked = renderSidebar({
    recent: [sidebarSession("s1", "需要确认会话", { active: 2, blocked: 1, paused: 0 })],
  });
  assert.ok(blocked.includes("side-bg-status is-blocked"));
  assert.match(blocked, new RegExp(`aria-label="${TEXT.sidebar.backgroundStatus.blocked}"`, "u"));

  const running = renderSidebar({
    recent: [sidebarSession("s1", "运行中会话", { active: 2, blocked: 0, paused: 1 })],
  });
  assert.ok(running.includes("side-bg-status is-running"));
  assert.match(running, new RegExp(`aria-label="${TEXT.sidebar.backgroundStatus.running}"`, "u"));
  assert.ok(running.includes("side-bg-spinner"), "a background-only row shows exactly one spinner");
  assert.doesNotMatch(running, /side-spinner(?!-)/u);

  const queued = renderSidebar({
    recent: [sidebarSession("s1", "排队中会话", { active: 1, blocked: 0, paused: 0, queued: 1 })],
  });
  assert.ok(queued.includes("side-bg-status is-queued"));
  assert.match(queued, new RegExp(`aria-label="${TEXT.sidebar.backgroundStatus.queued}"`, "u"));
  assert.doesNotMatch(queued, /side-bg-spinner/u, "a queued-only row is not a running spinner");

  const paused = renderSidebar({
    recent: [sidebarSession("s1", "已暂停会话", { active: 1, blocked: 0, paused: 1 })],
  });
  assert.ok(paused.includes("side-bg-status is-paused"));
  assert.match(paused, new RegExp(`aria-label="${TEXT.sidebar.backgroundStatus.paused}"`, "u"));

  const idle = renderSidebar({ recent: [sidebarSession("s1", "空闲会话")] });
  assert.doesNotMatch(idle, /side-bg-status|side-spinner/u);
});

test("the existing session run indicator stays beside the background state", () => {
  const markup = renderSidebar({
    recent: [sidebarSession("s1", "同时运行会话", { active: 1, blocked: 0, paused: 0 })],
    sessionRuns: { s1: { id: "run-1", status: "running" } },
  });
  assert.ok(markup.includes("side-spinner"));
  assert.ok(markup.includes("side-bg-status is-running"));
  assert.match(markup, new RegExp(`aria-label="${TEXT.sidebar.runStatus.running}"`, "u"));
  assert.match(markup, new RegExp(`aria-label="${TEXT.sidebar.backgroundStatus.running}"`, "u"));
});

test("the background task stylesheet is loaded and respects reduced motion", () => {
  const css = readFileSync(new URL("../src/styles/background-tasks.css", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/styles/index.css", import.meta.url), "utf8");
  assert.ok(index.includes('@import "./background-tasks.css";'));
  assert.match(css, /\.background-tasks-anchor\s*\{[^}]*position:\s*relative;/u);
  assert.match(css, /\.background-tasks-popover\s*\{[\s\S]*?position:\s*absolute;/u);
  assert.match(css, /\.background-task-stop\.is-armed\s*\{/u);
  assert.match(css, /@keyframes background-task-marquee\s*\{/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?background-task-spinner[\s\S]*?animation:\s*none;/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?background-task-title\.is-overflowing:hover \.background-task-title-inner\s*\{[^}]*animation:\s*none;/u);
});
