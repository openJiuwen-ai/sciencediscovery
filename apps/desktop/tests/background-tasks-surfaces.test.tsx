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
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import type { WorkspaceActions } from "../src/app/use-workspace.js";
import { emptyRunStream } from "../src/run-stream/model.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { Conversation } from "../src/views/Conversation.js";
import { SessionBar } from "../src/views/SessionBar.js";
import { Sidebar } from "../src/views/Sidebar.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { sidebarResize } from "./support/sidebar-resize.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

const barActions = { renameSession: async () => {} } as unknown as WorkspaceActions;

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

test("a wake notice carrying a watch record renders the background task notice", () => {
  const record = {
    agentId: "agent-1",
    kind: "watch" as const,
    message: "Watch evolve_run run-1 finished with status succeeded.",
    sourceId: "watch-1",
  };
  const message = wakeMessage({
    runtimeNotice: {
      executions: 0,
      prompt: "MODEL-ONLY-PROMPT",
      records: [record],
      timers: 0,
      watches: 1,
    },
  });
  const markup = renderToStaticMarkup(
    <Conversation
      client={client}
      detail={detail({ messages: [message] })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
  assert.ok(markup.includes(TEXT.backgroundTasks.notice.title));
  assert.ok(markup.includes(record.message));
  assert.ok(!markup.includes("MODEL-ONLY-PROMPT"), "the model-facing prompt stays hidden");
  assert.ok(markup.includes("is-watch-notice"));
});

test("a watch notice without a message falls back to a localized line", () => {
  const markup = renderToStaticMarkup(
    <Conversation
      client={client}
      detail={detail({
        messages: [wakeMessage({
          runtimeNotice: {
            executions: 0,
            prompt: "",
            records: [{ agentId: "a", kind: "watch", sourceId: "watch-9" }],
            timers: 0,
            watches: 1,
          },
        })],
      })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
  assert.ok(markup.includes(TEXT.backgroundTasks.notice.watchFallback("watch-9")));
});

test("a generic wake notice still stays hidden, and an interruption notice stays as it was", () => {
  const hidden = wakeMessage({ content: "GENERIC-WAKE-BODY", id: "wake-plain" });
  const generic = renderToStaticMarkup(
    <Conversation
      client={client}
      detail={detail({ messages: [hidden] })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
  assert.ok(!generic.includes("GENERIC-WAKE-BODY"));
  assert.ok(!generic.includes("后台任务通知"));

  const interrupted = wakeMessage({
    id: "wake-interrupted",
    runtimeNotice: {
      executions: 1,
      prompt: "MODEL-PROMPT",
      records: [{
        agentId: "a",
        kind: "watch",
        message: "Watch finished.",
        sourceId: "watch-2",
      }],
      timers: 0,
      wakeAfterRunId: "run-a",
      wakeAttempt: 2,
    },
  });
  const markup = renderToStaticMarkup(
    <Conversation
      client={client}
      detail={detail({ messages: [interrupted] })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
  assert.ok(markup.includes("中断恢复"));
  assert.ok(markup.includes("第 2 次尝试"));
  assert.ok(markup.includes(TEXT.backgroundTasks.notice.title));
  assert.ok(markup.includes("Watch finished."));
  assert.ok(!markup.includes("MODEL-PROMPT"));
});

test("the background watch notice is localized in English", () => {
  const previous = getLanguage();
  setLanguage("en");
  try {
    const markup = renderToStaticMarkup(
      <Conversation
        client={client}
        detail={detail({
          messages: [wakeMessage({
            runtimeNotice: {
              executions: 0,
              prompt: "",
              records: [{ agentId: "a", kind: "watch", message: "Watch finished.", sourceId: "w-1" }],
              timers: 0,
              watches: 1,
            },
          })],
        })}
        loading={false}
        onDecidePermission={() => Promise.resolve()}
        replays={[]}
        run={emptyRunStream()}
        workspaceFiles={[]}
      />,
    );
    assert.ok(markup.includes("Background task notice"));
    assert.ok(markup.includes("Watch finished."));
  } finally {
    setLanguage(previous);
  }
});

test("the unified background section is drawn at the foot of the transcript", () => {
  const markup = renderToStaticMarkup(
    <Conversation
      backgroundTasks={<div className="bg-section">UNIFIED-FOOTER</div>}
      client={client}
      detail={detail({
        messages: [
          { content: "QUESTION", createdAt: "2026-01-01T00:00:00.000Z", id: "q", role: "user" },
          { content: "ANSWER", createdAt: "2026-01-01T00:01:00.000Z", id: "a", role: "assistant" },
        ],
      })}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={[]}
    />,
  );
  assert.ok(markup.includes("UNIFIED-FOOTER"));
  assert.ok(markup.indexOf("ANSWER") < markup.indexOf("UNIFIED-FOOTER"));
});

test("the session bar capsule shows the active count and highlights blocked tasks", () => {
  const plain = renderToStaticMarkup(
    <SessionBar
      actions={barActions}
      background={{ active: 2, blocked: 0, paused: 1 }}
      detail={detail()}
      onOpenBackgroundTasks={() => {}}
      onToggleWorkspace={() => {}}
      workspaceOpen
    />,
  );
  assert.ok(plain.includes("bg-capsule"));
  assert.ok(!plain.includes("is-attention"));
  assert.ok(plain.includes(`${TEXT.backgroundTasks.capsule.label}`));
  assert.ok(plain.includes(`bg-capsule-count">2<`));
  assert.ok(plain.includes(`aria-label="${TEXT.backgroundTasks.capsule.aria(2, 0)}"`));

  const attention = renderToStaticMarkup(
    <SessionBar
      actions={barActions}
      background={{ active: 3, blocked: 2, paused: 0 }}
      detail={detail()}
      onOpenBackgroundTasks={() => {}}
      onToggleWorkspace={() => {}}
      workspaceOpen
    />,
  );
  assert.ok(attention.includes("bg-capsule is-attention"));
  assert.ok(attention.includes(TEXT.backgroundTasks.capsule.attention(2)));

  const bare = renderToStaticMarkup(
    <SessionBar actions={barActions} detail={detail()} onToggleWorkspace={() => {}} workspaceOpen />,
  );
  assert.ok(!bare.includes("bg-capsule"));
});

test("clicking the capsule asks for the background task list", async () => {
  let opened = 0;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <SessionBar
        actions={barActions}
        background={{ active: 1, blocked: 0, paused: 0 }}
        detail={detail()}
        onOpenBackgroundTasks={() => { opened += 1; }}
        onToggleWorkspace={() => {}}
        workspaceOpen
      />,
    );
  });
  const capsule = view.root.findAll((node) => node.type === "button" && String(node.props.className).includes("bg-capsule"))[0]!;
  await act(async () => { capsule.props.onClick(); });
  assert.equal(opened, 1);
  await act(async () => { view.unmount(); });
});

function sidebarSession(
  id: string,
  title: string,
  background?: { active: number; blocked: number; paused: number },
) {
  return {
    background,
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    projectId: "inbox",
    title,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as never;
}

test("each sidebar row shows its own background status regardless of the open session", () => {
  const markup = renderToStaticMarkup(
    <Sidebar
      actions={{ openSession: async () => {}, newSession: () => {}, createProject: async () => {} } as unknown as WorkspaceActions}
      activeSessionId="idle"
      projects={[]}
      recent={[
        sidebarSession("running", "运行中的会话", { active: 2, blocked: 0, paused: 1 }),
        sidebarSession("blocked", "需要确认的会话", { active: 1, blocked: 1, paused: 0 }),
        sidebarSession("paused", "暂停的会话", { active: 1, blocked: 0, paused: 1 }),
        sidebarSession("idle", "空闲会话", { active: 0, blocked: 0, paused: 0 }),
        sidebarSession("none", "没有摘要的会话"),
      ]}
      resize={sidebarResize()}
      sessionsByProject={{}}
    />,
  );
  assert.match(markup, /<span aria-label="运行中" class="side-bg-status is-running"/u);
  assert.match(markup, /<span aria-label="需要确认" class="side-bg-status is-blocked"/u);
  assert.match(markup, /<span aria-label="已暂停" class="side-bg-status is-paused"/u);
  assert.ok(markup.includes("需要确认"));
  assert.ok(markup.includes("已暂停"));
  // Only the running row carries the spinner.
  assert.equal(markup.split("side-bg-spinner").length - 1, 1);
  assert.equal(markup.split("side-bg-status ").length - 1, 3);
  const running = markup.indexOf("运行中的会话");
  const spinner = markup.indexOf("side-bg-spinner");
  assert.ok(running < spinner, "the running badge belongs to its own row");
});

test("clicking a row with a background badge still selects the session", async () => {
  const opened: string[] = [];
  const actions = {
    createProject: async () => {},
    newSession: () => {},
    openSession: async (id: string) => { opened.push(id); },
  } as unknown as WorkspaceActions;
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <Sidebar
        actions={actions}
        activeSessionId="other"
        projects={[]}
        recent={[sidebarSession("s1", "后台会话", { active: 1, blocked: 0, paused: 0 })]}
        resize={sidebarResize()}
        sessionsByProject={{}}
      />,
    );
  });
  const row = view.root.findAll((node) => node.type === "button" && String(node.props.className).includes("side-session"))[0]!;
  await act(async () => { await row.props.onClick(); });
  assert.deepEqual(opened, ["s1"]);
  await act(async () => { view.unmount(); });
});
