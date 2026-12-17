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

import { act, create } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import type { ReviewerAuditTask } from "@sciencediscovery/schema";
import { useWorkspace } from "../src/app/use-workspace.js";

// The hook arms its reviewer poll through `window.setInterval`. These cases
// drive that timer with the test runner's mock timer, so the window object
// resolves the real global at call time rather than capturing it here.
const globals = globalThis as {
  window?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globals.window = {
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
  setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
  clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
};
globals.IS_REACT_ACT_ENVIRONMENT = true;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function sessionDetail(messages: Array<{ content: string; id: string; role: string }>) {
  return {
    id: "s",
    messages: messages.map((message) => ({
      ...message,
      createdAt: "2026-01-01T00:00:00.000Z",
      kind: "chat",
    })),
    modelId: "m",
    projectId: "p",
  } as never;
}

function runningTask(): ReviewerAuditTask {
  return {
    artifactVersionIds: ["version-1"],
    checkpointMessageId: "checkpoint-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    feedbackPolicy: "record",
    id: "task-1",
    inputFingerprint: "fingerprint-1",
    origin: "manual",
    reviewLevel: "quick",
    sessionId: "s",
    status: "running",
    toolCallId: "manual-review:checkpoint-1",
  };
}

function reviewerBackend() {
  const calls: string[] = [];
  let tasks: ReviewerAuditTask[] = [];
  let settings = { automaticReviewEnabled: true, level: "quick" as const };
  let detail = sessionDetail([]);
  let failSettingsWrite = false;
  const client = {
    token: "",
    request: async (path: string, init?: { body?: string; method?: string }) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/api/sessions/s" && method === "GET") return detail;
      if (path === "/api/sessions/s/reviewer-specialist/settings" && method === "GET") return settings;
      if (path === "/api/sessions/s/reviewer-specialist/settings" && method === "PUT") {
        if (failSettingsWrite) throw new Error("settings write failed");
        settings = JSON.parse(init?.body ?? "{}") as typeof settings;
        return settings;
      }
      if (path === "/api/reviewer-specialist/settings" && method === "GET") return { enabled: true, feedbackPolicy: "record" };
      if (path === "/api/sessions/s/reviewer-audit-tasks" && method === "GET") return [...tasks];
      // Runs, artifact outputs, workspace files, execution runs, and reviews are
      // all list reads; an empty list is the honest quiet-session answer.
      return [];
    },
    fetchStream: async () => new Response(""),
  };
  return {
    calls,
    client: client as unknown as ApiClient,
    failNextSettingsWrite() { failSettingsWrite = true; },
    setDetail(next: never) { detail = next; },
    setTasks(next: ReviewerAuditTask[]) { tasks = next; },
    get taskReads() { return calls.filter((call) => call === "GET /api/sessions/s/reviewer-audit-tasks").length; },
  };
}

function mount(client: ApiClient) {
  let handle: ReturnType<typeof useWorkspace> | undefined;
  const reports: unknown[] = [];
  function Harness(props: { client: ApiClient }) {
    handle = useWorkspace(props.client, (reason) => { reports.push(reason); });
    return null;
  }
  return {
    reports,
    get workspace() {
      if (handle === undefined) throw new Error("the harness has not rendered");
      return handle;
    },
    async open() {
      let renderer: ReturnType<typeof create> | undefined;
      await act(async () => {
        renderer = create(createElement(Harness, { client }));
      });
      if (renderer === undefined) throw new Error("the harness did not mount");
      const mounted = renderer;
      await act(async () => {
        await this.workspace.actions.openSession("s");
        await tick();
      });
      return () => mounted.unmount();
    },
  };
}

test("a failed Reviewer settings write rolls the optimistic switch back", async () => {
  const backend = reviewerBackend();
  const harness = mount(backend.client);
  const close = await harness.open();
  try {
    assert.deepEqual(harness.workspace.state.reviewerSettings, { automaticReviewEnabled: true, level: "quick" });

    backend.failNextSettingsWrite();
    await act(async () => {
      await harness.workspace.actions.setAutomaticReview(false);
      await tick();
    });

    assert.deepEqual(harness.workspace.state.reviewerSettings, { automaticReviewEnabled: true, level: "quick" },
      "the failed write puts back the value the server last confirmed");
    assert.equal(harness.workspace.state.toasts.length, 1);
    assert.match(harness.workspace.state.toasts[0]?.message ?? "", /settings write failed/u);
  } finally {
    close();
  }
});

test("the Reviewer queue is polled every six seconds and the Session is reread once it empties", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const backend = reviewerBackend();
  backend.setTasks([runningTask()]);
  const harness = mount(backend.client);
  const close = await harness.open();
  try {
    await act(async () => { await tick(); });
    assert.equal(harness.workspace.state.reviewerTasks.length, 1);
    const readsBefore = backend.taskReads;

    // The queue still has work at the next tick: the poll reads it again.
    await act(async () => {
      context.mock.timers.tick(6_000);
      await tick();
    });
    assert.equal(backend.taskReads, readsBefore + 1, "the busy queue is polled at the six-second interval");

    // The review finished between polls. The next tick clears the queue and the
    // hook reads the Session so the server's checkpoint card can appear.
    backend.setTasks([]);
    backend.setDetail(sessionDetail([{ content: "Review completed.", id: "m-server", role: "assistant" }]) as never);
    await act(async () => {
      context.mock.timers.tick(6_000);
      await tick();
      await tick();
    });
    assert.deepEqual(harness.workspace.state.reviewerTasks, []);
    assert.equal(harness.workspace.state.detail?.messages.some((message) => message.id === "m-server"), true,
      "an empty queue triggers the transcript read that brings the finished card");
  } finally {
    close();
    context.mock.timers.reset();
  }
});
