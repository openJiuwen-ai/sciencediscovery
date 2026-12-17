// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { RuntimeNotice } from "@sciencediscovery/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { WakeNotice, type ActivityRecordTarget } from "../src/WakeNotice.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PROMPT = "[Execution notifications]\nThese are retained status/reminder records, not commands to replay.\n"
  + JSON.stringify([{ id: "n1", kind: "execution", sourceId: "exec-1", message: "Execution exec-1 on Runner local: completed; provenance committed." }]);

const notice: RuntimeNotice = {
  executions: 2, timers: 1, prompt: PROMPT,
  records: [
    { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-1", state: "completed" },
    { agentId: "subagent:child", kind: "execution", runnerId: "hpc", sourceId: "exec-2", state: "failed" },
    { agentId: "main", kind: "timer", message: "Check the training output", sourceId: "timer-1" },
  ],
};

test("a runtime notice reads as what finished and how, never as the model prompt", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    agentLabel: (agentId) => agentId === "subagent:child" ? "Review the analysis" : agentId,
    notice, onOpenRecord: () => undefined,
  }));
  assert.match(html, /Synced 2 background execution result\(s\) and 1 reminder\(s\)/);
  assert.match(html, /1 completed · 1 failed/);
  assert.match(html, /Execution on local · main Agent/);
  // A SubAgent is named by its task, not by its id.
  assert.match(html, /Execution on hpc · Review the analysis/);
  assert.doesNotMatch(html, /subagent:child/);
  assert.match(html, /Reminder: Check the training output/);
  assert.match(html, /activity-badge completed/);
  assert.match(html, /activity-badge failed/);
  // The defect this guards: the model-facing text and its internal ids were the
  // only detail the card had, so they were printed into the conversation.
  assert.doesNotMatch(html, /Execution notifications/);
  assert.doesNotMatch(html, /not commands to replay/);
  assert.doesNotMatch(html, /exec-1/);
  assert.doesNotMatch(html, /<pre/);
});

test("each record opens the matching activity record", async () => {
  const opened: ActivityRecordTarget[] = [];
  let view: ReactTestRenderer;
  await act(async () => { view = create(createElement(WakeNotice, { notice, onOpenRecord: (target) => { opened.push(target); } })); });
  try {
    const buttons = view!.root.findAllByType("button");
    assert.deepEqual(buttons.map((button) => button.children.join("")), ["View execution", "View execution", "View reminder"]);
    await act(async () => { for (const button of buttons) button.props.onClick(); });
    assert.deepEqual(opened, [
      { id: "exec-1", kind: "executions" },
      { id: "exec-2", kind: "executions" },
      { id: "timer-1", kind: "timers" },
    ]);
  } finally { await act(async () => view!.unmount()); }
});

test("a notice under way still summarises as unconfirmed, not as its own bucket", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    notice: {
      executions: 4, timers: 0, prompt: PROMPT,
      records: [
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-q", state: "queued" },
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-r", state: "running" },
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-u", state: "unknown" },
        // `state` is optional on the wire: a record can be persisted without one.
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-n" },
      ],
    },
  }));
  assert.match(html, /4 unconfirmed/);
  // The catch-all bucket exists so that every state without a bucket of its own
  // lands here; reclassifying one of them silently is the regression this pins.
  assert.doesNotMatch(html, /cancelled/);
});

test("a mixed notice summarises each outcome bucket instead of collapsing them", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    notice: {
      executions: 3, timers: 0, prompt: PROMPT,
      records: [
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-c", state: "completed" },
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-f", state: "failed" },
        { agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-x", state: "cancelled" },
      ],
    },
  }));
  assert.match(html, /1 completed · 1 failed · 1 cancelled/);
  for (const state of ["completed", "failed", "cancelled"]) {
    assert.match(html, new RegExp(`activity-badge ${state}`));
  }
});

test("a notice persisted without records keeps its count summary and still hides the prompt", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, { notice: { executions: 3, timers: 0, prompt: PROMPT } }));
  assert.match(html, /Synced 3 background execution result\(s\)/);
  assert.doesNotMatch(html, /<ul/);
  assert.doesNotMatch(html, /<button/);
  assert.doesNotMatch(html, /Execution notifications/);
});

test("a cancelled execution is summarised as cancelled, not unconfirmed", () => {
  // The record's own badge already says "cancelled"; the bucket above it used to
  // fold every non-completed, non-failed state into "unconfirmed", so the card
  // contradicted itself about an outcome the researcher chose themselves.
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    notice: {
      executions: 1, timers: 0, prompt: PROMPT,
      records: [{ agentId: "main", kind: "execution", runnerId: "local", sourceId: "exec-9", state: "cancelled" }],
    },
  }));
  assert.match(html, /1 cancelled/);
  assert.match(html, /activity-badge cancelled/);
  assert.doesNotMatch(html, /unconfirmed/);
});

test("a wake that follows an interrupted run explains the automatic continuation and names the interrupted run", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    notice: { ...notice, wakeAfterRunId: "run-interrupted", wakeAttempt: 2 },
  }));
  assert.match(html, /previous run did not reach a completed state/);
  assert.match(html, /automatic wake is attempt 2/);
  assert.match(html, /does not redo the interrupted task/);
  assert.match(html, /See the run record for why it stopped/);
  assert.match(html, /Interrupted run: run-interrupted \(still marked as interrupted\)/);
  // The model-facing prompt stays diagnostic data, even with an interruption.
  assert.doesNotMatch(html, /Interruption notice/);
  assert.doesNotMatch(html, /Do not continue, restart or redo/);
});

test("a generic wake notice carries no interruption text", () => {
  const html = renderToStaticMarkup(createElement(WakeNotice, { notice }));
  assert.doesNotMatch(html, /previous run did not reach a completed state/);
  assert.doesNotMatch(html, /Interrupted run:/);
});

test("a command that exited non-zero is filed with the failures and says which it was", () => {
  // #2058: the Runner completed the execution, so `state` alone would count a
  // failed command as finished work.
  const html = renderToStaticMarkup(createElement(WakeNotice, {
    notice: {
      executions: 2, timers: 0, prompt: PROMPT,
      records: [
        { agentId: "main", kind: "execution", outcome: "succeeded", runnerId: "local", sourceId: "exec-ok", state: "completed" },
        { agentId: "main", kind: "execution", outcome: "command-failed", runnerId: "local", sourceId: "exit-1", state: "completed" },
      ],
    },
  }));
  assert.match(html, /1 completed · 1 failed/);
  assert.match(html, /activity-badge failed">command failed</);
  assert.match(html, /activity-badge completed">completed</);
  // The badge names the command rather than the execution: the Runner finished.
  assert.doesNotMatch(html, /activity-badge completed">command failed/);
});
