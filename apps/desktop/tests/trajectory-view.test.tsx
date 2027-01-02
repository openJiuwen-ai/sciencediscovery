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
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { TEXT } from "../src/text.js";
import { Trajectory } from "../src/views/Trajectory.js";
import { StubClient, split } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const entry = {
  id: "entry-a1", agentId: "main:s", kind: "output", eventType: "model.completed",
  label: "model.completed", timestamp: "2026-12-04T10:00:02.000Z", turn: 1, contextId: "context:one",
};

const index = {
  schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
  agents: [{ id: "main:s", label: "Main" }],
  entries: [
    entry,
    { id: "entry-t1", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "bash", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:one", callId: "c1" },
    { id: "entry-t2", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "bash", timestamp: "2026-12-04T10:00:04.000Z", endTime: "2026-12-04T10:00:05.000Z", turn: 1, contextId: "context:one", callId: "c1", resultPreview: "ok" },
  ],
  warnings: [],
};

const inputs = {
  schemaVersion: 1, sessionId: "s",
  requests: [{
    id: "context:one", agentId: "main:s", turn: 1, first: true,
    systemPrompt: "You are a careful scientist.", toolCount: 2, messageCount: 4,
    rows: [
      { kind: "user", text: "question one", position: 0 },
      { kind: "context", source: "durable:active_skills", text: "skills", position: 3 },
    ],
  }],
};

const detail = {
  entry,
  value: { result: "answer" },
  context: {
    input: { systemPrompt: "You are a careful scientist.", history: [{ role: "user", content: "question one" }], tools: [] },
    blocks: [], assembly: {}, state: {},
  },
};

/**
 * One model call with a wall clock: the input was captured at 10:00:00, the
 * thinking channel produced the first output at 10:00:01, the reply text began
 * at 10:00:02 and the call completed at 10:00:03. Neither the reply entry nor
 * the request row carries an `endTime` of its own — the completion timestamp
 * is the request's end, exactly as the service records it.
 */
const timedEntry = {
  id: "entry-a1", agentId: "main:s", kind: "output", eventType: "model.completed",
  label: "model.completed", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:one",
};

const timedIndex = {
  schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
  agents: [{ id: "main:s", label: "Main" }],
  entries: [
    { id: "context:one", agentId: "main:s", kind: "input", eventType: "context.captured", label: "model.input", timestamp: "2026-12-04T10:00:00.000Z", turn: 1, contextId: "context:one" },
    { id: "entry-think", agentId: "main:s", kind: "output", eventType: "assistant.thinking.delta", label: "assistant.thinking.delta", timestamp: "2026-12-04T10:00:01.000Z", endTime: "2026-12-04T10:00:01.500Z", turn: 1, contextId: "context:one" },
    { id: "entry-text", agentId: "main:s", kind: "output", eventType: "assistant.delta", label: "assistant.delta", timestamp: "2026-12-04T10:00:02.000Z", endTime: "2026-12-04T10:00:02.500Z", turn: 1, contextId: "context:one" },
    timedEntry,
    { id: "entry-t1", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "bash", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:one", callId: "c1" },
    { id: "entry-t2", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "bash", timestamp: "2026-12-04T10:00:04.000Z", endTime: "2026-12-04T10:00:05.000Z", turn: 1, contextId: "context:one", callId: "c1", resultPreview: "ok" },
  ],
  warnings: [],
};

const timedInputs = {
  schemaVersion: 1, sessionId: "s",
  requests: [{
    id: "context:one", agentId: "main:s", turn: 1, first: true,
    systemPrompt: "You are a careful scientist.", toolCount: 2, messageCount: 4,
    rows: [{ kind: "user", text: "question one", position: 0 }],
  }],
};

function client(): StubClient {
  return new StubClient()
    .reply(index)
    .reply(inputs)
    .reply(detail);
}

function markup(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

function rows(renderer: ReactTestRenderer, kind: string) {
  return renderer.root.findAll((node) => node.props?.className === "trajectory-row" && node.props?.["data-kind"] === kind);
}

/** The rows drawn inside an expanded sub-agent carry a second class. */
function subRows(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => typeof node.props?.className === "string"
    && node.props.className.includes("trajectory-sub-row") && node.props["data-kind"] !== undefined);
}

function buttonWith(renderer: ReactTestRenderer, label: string) {
  return renderer.root.findAll((node) => node.type === "button"
    && node.children.some((child) => typeof child === "string" && child.includes(label)));
}

function searchInput(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.type === "input")[0]!;
}

function requestDots(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.props?.className === "trajectory-request-dot");
}

/** The duration cell of the first row of one kind: its text and hover title. */
function timeCell(renderer: ReactTestRenderer, kind: string): { text: string; title: string | undefined } {
  const row = rows(renderer, kind)[0];
  assert.ok(row !== undefined, `a ${kind} row is drawn`);
  const cell = row.findAll((node) => node.props?.className === "trajectory-time")[0];
  assert.ok(cell !== undefined, `the ${kind} row has a duration cell`);
  return { text: cell.children.join(""), title: cell.props.title };
}

/** One value of the inspector's definition list, by its term. */
function field(renderer: ReactTestRenderer, term: string): string | undefined {
  const termNode = renderer.root.findAll((node) => node.type === "dt" && node.children.join("") === term);
  if (termNode.length === 0) return undefined;
  const value = termNode[0]!.parent!.findAll((node) => node.type === "dd")[0];
  return value?.children.join("");
}

/** A span as the ledger prints it, in milliseconds, so two of them can be added. */
function millisecondsOf(text: string | undefined): number {
  const match = /^([\d.]+) (ms|s)$/u.exec(text ?? "");
  assert.ok(match, `"${text}" is a duration, not a clock`);
  return match[2] === "s" ? Number(match[1]) * 1000 : Number(match[1]);
}

async function openRequest(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => { requestDots(renderer)[0]!.props.onClick({ stopPropagation: () => undefined }); });
  await settle();
}

async function type(renderer: ReactTestRenderer, value: string): Promise<void> {
  await act(async () => { searchInput(renderer).props.onChange({ currentTarget: { value } }); });
  await settle();
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

/** The component listens for Esc on `window`; this suite has no DOM, so the
 *  listener is captured here and pressed directly. */
function keyboardHost(): { press(key: string): Promise<void>; restore(): void } {
  const listeners = new Set<(event: { key: string; preventDefault: () => void }) => void>();
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = {
    addEventListener: (type: string, handler: never) => {
      if (type === "keydown") listeners.add(handler);
    },
    removeEventListener: (type: string, handler: never) => {
      if (type === "keydown") listeners.delete(handler);
    },
  };
  return {
    press: async (key) => {
      await act(async () => {
        for (const handler of [...listeners]) handler({ key, preventDefault: () => undefined });
      });
    },
    restore: () => { globals.window = previous; },
  };
}

describe("trajectory board", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("draws the request rows, the recorded entries and the first prompt", async () => {
    const stub = client();
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.equal(stub.calls.length, 2, "one index read and one batch of rows");
      assert.equal(split(stub.calls[0]!).pathname, "/api/sessions/s/trajectory");
      assert.equal(split(stub.calls[1]!).pathname, "/api/sessions/s/trajectory/input-rows");
      const painted = markup(view);
      assert.match(painted, new RegExp(TEXT.trajectoryView.turn(1)));
      assert.match(painted, /question one/);
      assert.match(painted, /skills/);
      assert.match(painted, /bash/);
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-timeline").length, 1);
      assert.ok(view.root.findAll((node) => node.props?.className === "trajectory-timeline-block").length > 0);
      assert.equal(rows(view, "request").length, 0, "the request is a dot, not a row");
      assert.equal(requestDots(view).length, 1);
      assert.equal(rows(view, "tool").length, 1, "the call and its result share one row");
      assert.equal(rows(view, "tool-result").length, 0);
      // Every ledger row shows the three token cells; an unreported one is a dash.
      const reply = rows(view, "assistant")[0]!;
      const replyCells = reply.findAll((node) => node.props?.className === "trajectory-tokens");
      assert.equal(replyCells.length, 3);
      assert.ok(replyCells.every((cell) => JSON.stringify(cell.children).includes("—")), "an unreported usage is a dash");
      assert.equal(rows(view, "tool")[0]!.findAll((node) => node.props?.className === "trajectory-tokens").length, 0,
        "a row that carries no request usage leaves the cells empty");
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-columns").length, 1, "the column titles are shown");
      assert.match(painted, new RegExp(TEXT.trajectoryView.inspector.elapsed), "the duration column is labelled");
      assert.notEqual(TEXT.trajectoryView.inspector.elapsed, TEXT.trajectoryView.duration,
        "the column does not reuse the toolbar's time-scale toggle label");
      assert.equal(buttonWith(view, TEXT.trajectoryView.duration)[0]!.props["aria-pressed"], false,
        "equal-width blocks are the default");
      // The dot opens the request's own inspector, with the metadata the row used to carry.
      await openRequest(view);
      assert.equal(stub.calls.length, 3, "the dot reads the request's recorded detail");
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.messages));
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.tools));
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.options)[0]!.props.onClick(); });
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.noConfig));
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("opens the request's snapshot, closes the inspector with Esc, then leaves the board", async () => {
    const stub = client();
    const host = keyboardHost();
    let closed = 0;
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => { closed += 1; }} sessionId="s" />);
    });
    try {
      await settle();
      await openRequest(view);
      assert.equal(stub.calls.length, 3, "selecting a request reads its recorded detail");
      assert.equal(split(stub.calls[2]!).pathname, "/api/sessions/s/trajectory/detail");
      assert.equal(split(stub.calls[2]!).query.get("id"), "entry-a1");
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.overview));
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.messages));

      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.raw)[0]!.props.onClick(); });
      assert.match(markup(view), /careful scientist/);

      await host.press("Escape");
      assert.equal(markup(view).includes(TEXT.trajectoryView.inspector.overview), false, "the inspector stays open");
      assert.equal(closed, 0, "the first Esc closes the inspector only");

      await host.press("Escape");
      assert.equal(closed, 1, "the second Esc returns to the conversation");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("explains an empty session instead of drawing a blank board", async () => {
    const stub = new StubClient().reply({
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z", agents: [], entries: [], warnings: [],
    });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.empty));
      assert.equal(stub.calls.length, 1, "an empty index asks for no rows");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("a delegation row expands the sub-agent's own ledger and shows its summary", async () => {
  const call = {
    id: "task-call", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "task",
    timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
  };
  const result = {
    id: "task-result", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "task",
    timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
  };
  const subAgent = { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" };
  const childOut = {
    id: "child-out", agentId: "subagent:child", kind: "output", eventType: "model.completed",
    label: "model.completed", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:sub", runId: "run-1",
  };
  const childTool = {
    id: "child-tool", agentId: "subagent:child", kind: "tool", eventType: "tool.started",
    label: "read_file", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:sub", runId: "run-1",
  };
  const subIndex = {
    schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
    agents: [{ id: "main:s", label: "Main" }, subAgent],
    entries: [
      { ...call },
      { id: "main-out", agentId: "main:s", kind: "output", eventType: "model.completed", label: "model.completed", timestamp: "2026-12-04T10:00:07.000Z", turn: 1, contextId: "context:one", runId: "run-1" },
      { ...result },
      childOut, childTool,
    ],
    warnings: [],
  };
  const subInputs = {
    schemaVersion: 2, sessionId: "s",
    requests: [
      { id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "rules", toolCount: 1, messageCount: 2, rows: [] },
    ],
  };
  const childInputs = {
    schemaVersion: 1, sessionId: "s",
    requests: [{
      id: "context:sub", agentId: "subagent:child", turn: 1, first: true, systemPrompt: "child rules", toolCount: 1, messageCount: 7,
      rows: [{ kind: "user", text: "核查这个结构", position: 0 }],
    }],
  };
  const callDetail = { entry: call, value: { trace: { args: { description: "核查结构", subagent_type: "general" } } }, context: { input: {}, blocks: [], assembly: {}, state: {} } };
  const resultDetail = {
    entry: result,
    value: { trace: { details: { summary: { id: "subagent:child", status: "completed", finalText: "核对完成" } } } },
    context: { input: {}, blocks: [], assembly: {}, state: {} },
  };
  const stub = new StubClient().reply(subIndex).reply(subInputs).reply(childInputs).reply(callDetail).reply(resultDetail);
  const host = keyboardHost();
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
  });
  try {
    await settle();
    const expand = view.root.findAll((node) => node.props?.className === "trajectory-expand");
    assert.equal(expand.length, 1);
    assert.match(JSON.stringify(expand[0]!.children), new RegExp(TEXT.trajectoryView.expandSubagent(2)));

    await act(async () => { expand[0]!.props.onClick({ stopPropagation: () => undefined }); });
    await settle();
    assert.match(markup(view), /核查这个结构/);
    assert.match(markup(view), new RegExp(TEXT.trajectoryView.subagentTitle("核查结构")));

    const collapse = view.root.findAll((node) => node.props?.className === "trajectory-expand");
    await act(async () => { collapse[0]!.props.onClick({ stopPropagation: () => undefined }); });
    assert.equal(markup(view).includes("核查这个结构"), false);

    const taskRow = rows(view, "tool")[0]!;
    await act(async () => { taskRow.props.onClick(); });
    await settle();
    const painted = markup(view);
    assert.match(painted, /核查结构/);
    assert.match(painted, /general/);
    assert.match(painted, /completed/);
    assert.match(painted, /核对完成/);

    // The sub-agent keeps its own request boundary, and its inspector numbers
    // the request in that sub-ledger. Reopen the section the fold test closed.
    const reopen = view.root.findAll((node) => node.props?.className === "trajectory-expand");
    await act(async () => { reopen[0]!.props.onClick({ stopPropagation: () => undefined }); });
    await settle();
    const dots = view.root.findAll((node) => node.props?.className === "trajectory-request-dot");
    const subDots = dots.filter((node) => {
      for (let parent = node.parent; parent !== null; parent = parent.parent) {
        if (typeof parent.props?.className === "string" && parent.props.className.includes("trajectory-sub-row")) return true;
      }
      return false;
    });
    assert.equal(subDots.length, 1, "the sub-agent request keeps its dot");
    await act(async () => { subDots[0]!.props.onClick({ stopPropagation: () => undefined }); });
    await settle();
    const inspectors = view.root.findAll((node) => node.props?.className === "trajectory-inspector");
    assert.equal(inspectors.length, 1);
    const requestDt = inspectors[0]!.findAll((node) =>
      node.type === "dt" && node.children.join("") === TEXT.trajectoryView.inspector.request);
    assert.equal(requestDt.length, 1);
    const requestDd = requestDt[0]!.parent!.findAll((node) => node.type === "dd");
    assert.deepEqual(requestDd[0]!.children, ["1"], "the sub request keeps its own number");
    const inspectorTitles = inspectors[0]!.findAll((node) => node.props?.className === "trajectory-kind");
    assert.deepEqual(inspectorTitles[0]!.children, [TEXT.trajectoryView.kind.request(1)]);
    const inspectorMarkup = markup(view);
    assert.match(inspectorMarkup, new RegExp(TEXT.trajectoryView.inspector.messages));
    assert.match(inspectorMarkup, /"7"/);

    // The options tab shows the recorded configuration, or says none exists.
    await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.options)[0]!.props.onClick(); });
    assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.noConfig));
  } finally {
    await act(async () => { view.unmount(); });
    host.restore();
  }
});

  it("expands, searches and plots second-level sub-agents under their parent", async () => {
    const mainId = "main:s", childId = "subagent:child", grandId = "subagent:grand";
    const nestedIndex = {
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
      agents: [
        { id: mainId, label: "Main" },
        { id: childId, label: "核查结构", parentId: mainId, parentRunId: "run-1" },
        { id: grandId, label: "二级子任务", parentId: childId, parentRunId: "run-2", usage: { input: 9, output: 2 } },
      ],
      entries: [
        { id: "main-task", agentId: mainId, kind: "tool", eventType: "tool.started", label: "task",
          timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1" },
        { id: "main-task-result", agentId: mainId, kind: "tool", eventType: "tool.completed", label: "task",
          timestamp: "2026-12-04T10:00:08.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1" },
        { id: "main-out", agentId: mainId, kind: "output", eventType: "model.completed", label: "model.completed",
          timestamp: "2026-12-04T10:00:09.000Z", turn: 1, contextId: "context:one", preview: "主回答", usage: { input: 11, output: 7 } },
        { id: "child-task", agentId: childId, kind: "tool", eventType: "tool.started", label: "task",
          timestamp: "2026-12-04T10:00:02.000Z", turn: 1, contextId: "context:sub", runId: "agent-run-2", requestExecutionId: "run-2", callId: "task-2" },
        { id: "child-task-result", agentId: childId, kind: "tool", eventType: "tool.completed", label: "task",
          timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:sub", runId: "agent-run-2", requestExecutionId: "run-2", callId: "task-2" },
        { id: "child-out", agentId: childId, kind: "output", eventType: "model.completed", label: "model.completed",
          timestamp: "2026-12-04T10:00:07.000Z", turn: 1, contextId: "context:sub", preview: "子回答" },
        { id: "grand-out", agentId: grandId, kind: "output", eventType: "model.completed", label: "model.completed",
          timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:grand", preview: "二级回答", usage: { input: 4, output: 3 } },
        { id: "grand-tool", agentId: grandId, kind: "tool", eventType: "tool.started", label: "grand_probe_tool",
          timestamp: "2026-12-04T10:00:04.000Z", turn: 1, contextId: "context:grand", callId: "grand-call",
          preview: 'grand_probe_tool {"x":1}' },
        { id: "grand-tool-result", agentId: grandId, kind: "tool", eventType: "tool.completed", label: "grand_probe_tool",
          timestamp: "2026-12-04T10:00:05.000Z", turn: 1, contextId: "context:grand", callId: "grand-call",
          resultPreview: "grand result" },
      ],
      warnings: [],
    };
    const mainInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{ id: "context:one", agentId: mainId, turn: 1, first: true, systemPrompt: "rules", toolCount: 1, messageCount: 1,
        rows: [{ kind: "user", text: "主问题", position: 0 }] }],
    };
    const childInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{ id: "context:sub", agentId: childId, turn: 1, first: true, systemPrompt: "child rules", toolCount: 1, messageCount: 1,
        rows: [{ kind: "user", text: "子问题", position: 0 }] }],
    };
    const grandInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{ id: "context:grand", agentId: grandId, turn: 1, first: true, systemPrompt: "grand rules", toolCount: 1, messageCount: 1,
        rows: [{ kind: "user", text: "二级问题", position: 0 }] }],
    };
    const stub = new StubClient().reply(nestedIndex).reply(mainInputs).reply(childInputs).reply(grandInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.equal(markup(view).includes("二级子任务"), false, "a nested Agent stays folded until its parent opens");

      await act(async () => {
        view.root.findAll((node) => node.props?.className === "trajectory-expand")[0]!.props.onClick({ stopPropagation: () => undefined });
      });
      await settle();
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.subagentTitle("核查结构")));
      const isRow = (node: { props?: Record<string, unknown> }): boolean =>
        typeof node.props?.className === "string" && node.props.className.includes("trajectory-row");
      const childRow = view.root.findAll((node) => isRow(node) && node.props?.["data-row-key"] === "entry:child-task")[0];
      assert.ok(childRow, "the child delegation row is drawn under its own ledger");
      const childExpand = childRow.findAll((node) => node.props?.className === "trajectory-expand")[0];
      assert.ok(childExpand, "a nested delegation keeps its own expand control");
      await act(async () => { childExpand.props.onClick({ stopPropagation: () => undefined }); });
      await settle();
      const painted = markup(view);
      assert.match(painted, new RegExp(TEXT.trajectoryView.subagentTitle("二级子任务")));
      assert.match(painted, /二级回答/);
      assert.match(painted, /grand_probe_tool/);
      assert.match(painted, /grand result/);

      const grandRow = view.root.findAll((node) => isRow(node) && node.props?.["data-row-key"] === "entry:grand-out")[0];
      assert.ok(grandRow, "the grandchild reply is drawn");
      assert.equal(grandRow.props["data-depth"], 2);
      assert.equal(grandRow.props["data-subagent"], grandId);
      const grandTokens = grandRow.findAll((node) => node.props?.className === "trajectory-tokens")
        .map((node) => node.children.join(""));
      assert.deepEqual(grandTokens, ["4", "3", "—"], "the nested reply keeps its own usage cells");

      const laneSpans = view.root.findAll((node) => node.props?.className === "trajectory-timeline-label");
      const laneLabels = laneSpans.map((node) => node.children.join(""));
      assert.deepEqual(laneLabels, ["主 Agent", "核查结构", "↳ 二级子任务"],
        "a nested lane keeps its own label with a depth marker");
      assert.equal(laneSpans[2]!.props.title, "核查结构 / 二级子任务",
        "the nested lane's hover title names its parent chain");
      const grandBlock = view.root.findAll((node) => node.props?.className === "trajectory-timeline-block"
        && node.props?.["data-row-key"] === "entry:grand-out");
      assert.equal(grandBlock.length, 1, "the grandchild reply has its own timeline block");
      await act(async () => { grandBlock[0]!.props.onClick({ stopPropagation: () => undefined }); });
      await settle();
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-inspector").length, 1);
      const selectedGrand = view.root.findAll((node) => isRow(node) && node.props?.["data-row-key"] === "entry:grand-out")[0];
      assert.equal(selectedGrand?.props["data-selected"], true, "the timeline selects the nested row");

      await act(async () => {
        buttonWith(view, TEXT.trajectoryView.subCalls)[0]!.props.onClick();
      });
      await settle();
      assert.equal(markup(view).includes("grand_probe_tool"), false);
      await type(view, "grand_probe_tool");
      assert.match(markup(view), /grand_probe_tool/);
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.subagentTitle("核查结构")));
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.subagentTitle("二级子任务")));
      const searchedLanes = view.root.findAll((node) => node.props?.className === "trajectory-timeline-label")
        .map((node) => node.children.join(""));
      assert.deepEqual(searchedLanes, ["主 Agent", "核查结构", "↳ 二级子任务"],
        "search opens the nested lane chain while the query is active");
      await type(view, "");
      assert.equal(markup(view).includes("grand_probe_tool"), false);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("filters the ledger by what a row says and opens the fold that hides a hit", async () => {
    const stub = client();
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      // Fold the turn first: a hit inside it must still become visible.
      await act(async () => { view.root.findAll((node) => node.props?.className === "trajectory-turn")[0]!.props.onClick(); });
      assert.equal(rows(view, "tool").length, 0);
      assert.equal(markup(view).includes(TEXT.trajectoryView.turn(1)), true, "the folded turn keeps its header");

      await type(view, "bash");
      assert.equal(rows(view, "tool").length, 1, "the tool call matches by its recorded label");
      assert.equal(rows(view, "request").length, 0, "rows the query does not name stay out");
      assert.equal(markup(view).includes("careful scientist"), false, "the header filters with the rest");

      await type(view, "question one");
      assert.equal(rows(view, "request").length, 0, "an input row matches by its text");
      assert.ok(markup(view).includes("question one"));

      await type(view, "nothing matches this");
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.searchEmpty));

      await type(view, "");
      assert.equal(rows(view, "tool").length, 0, "clearing restores the fold the user set");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("folds every turn and every call from the toolbar", async () => {
    const stub = client();
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.turns)[0]!.props.onClick(); });
      assert.equal(rows(view, "assistant").length, 0);
      assert.equal(markup(view).includes(TEXT.trajectoryView.turn(1)), true);
      assert.equal(buttonWith(view, TEXT.trajectoryView.turns)[0]!.props["aria-pressed"], true);

      await act(async () => { buttonWith(view, TEXT.trajectoryView.turns)[0]!.props.onClick(); });
      assert.equal(rows(view, "assistant").length, 1);

      await act(async () => { buttonWith(view, TEXT.trajectoryView.calls)[0]!.props.onClick(); });
      assert.equal(rows(view, "tool").length, 0, "the call fold hides tool calls");
      assert.equal(rows(view, "assistant").length, 1, "the reply that made them stays");

      await act(async () => { buttonWith(view, TEXT.trajectoryView.calls)[0]!.props.onClick(); });
      assert.equal(rows(view, "tool").length, 1);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("opens a sub-agent when the search hit is inside it, and keeps its delegation row under the call fold", async () => {
    const call = {
      id: "task-call", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "task",
      timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1",
    };
    const result = {
      id: "task-result", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "task",
      timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1",
    };
    const childTool = {
      id: "child-tool", agentId: "subagent:child", kind: "tool", eventType: "tool.started",
      label: "read_file", timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:sub", runId: "run-1",
    };
    const subIndex = {
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
      agents: [
        { id: "main:s", label: "Main" },
        { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" },
      ],
      entries: [call, result, childTool],
      warnings: [],
    };
    const subInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{ id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "rules", toolCount: 1, messageCount: 1, rows: [] }],
    };
    const childInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{
        id: "context:sub", agentId: "subagent:child", turn: 1, first: true, systemPrompt: "child rules", toolCount: 1, messageCount: 1,
        rows: [{ kind: "user", text: "核查这个结构", position: 0 }],
      }],
    };
    const stub = new StubClient().reply(subIndex).reply(subInputs).reply(childInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.equal(markup(view).includes(TEXT.trajectoryView.subagentTitle("核查结构")), false);

      await type(view, "read_file");
      assert.equal(stub.calls.length, 3, "the matching sub-agent's rows are loaded");
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.subagentTitle("核查结构")));
      assert.match(markup(view), /read_file/);
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-expand").length, 1);

      await type(view, "");
      await act(async () => { buttonWith(view, TEXT.trajectoryView.calls)[0]!.props.onClick(); });
      assert.equal(rows(view, "tool").length, 1, "the delegation row keeps its own control");
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-expand").length, 1);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("offers the earlier page when a sub-agent's hit is outside the loaded window", async () => {
    const taskCall = {
      id: "task-call", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "task",
      timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
    };
    const taskResult = {
      id: "task-result", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "task",
      timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
    };
    // More requests than one window (20 plus the pinned first), with the only
    // hit in request 2, which the initial window does not load.
    const childEntries = Array.from({ length: 23 }, (_, index) => ({
      id: `child-${index}`, agentId: "subagent:child", kind: "tool", eventType: "tool.completed",
      label: index === 1 ? "read_file" : "other_tool", turn: 1, contextId: `context:sub:${index}`, runId: "run-1",
      timestamp: new Date(Date.UTC(2026, 11, 4, 11, 0, index)).toISOString(),
    }));
    const subIndex = {
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T11:30:00.000Z",
      agents: [
        { id: "main:s", label: "Main" },
        { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" },
      ],
      entries: [taskCall, taskResult, ...childEntries],
      warnings: [],
    };
    const request = (index: number) => ({
      id: `context:sub:${index}`, agentId: "subagent:child", turn: 1, rows: [],
    });
    const firstPage = [request(0), ...Array.from({ length: 20 }, (_, offset) => request(offset + 3))];
    const earlierPage = [request(1), request(2)];
    const stub = new StubClient()
      .reply(subIndex)
      .reply({ schemaVersion: 1, sessionId: "s", requests: [{ id: "context:one", agentId: "main:s", turn: 1, first: true, rows: [] }] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: firstPage })
      .reply({ schemaVersion: 1, sessionId: "s", requests: earlierPage });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await type(view, "read_file");
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.searchEarlier));
      assert.equal(subRows(view).length, 0, "the hit sits in a request the window did not load");
      assert.equal(stub.calls.length, 3, "the sub-agent's first page was read");

      const earlier = buttonWith(view, TEXT.trajectoryView.loadEarlier);
      await act(async () => { earlier[0]!.props.onClick(); });
      await settle();
      assert.equal(stub.calls.length, 4, "the page holding the hit was read");
      assert.equal(subRows(view).length, 1, "only the matching record is drawn");
      assert.equal(markup(view).includes(TEXT.trajectoryView.searchEarlier), false, "the hit is on screen now");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("surfaces a missing sub-agent snapshot and ends its earlier paging once every request is resolved", async () => {
    const taskCall = {
      id: "task-call", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "task",
      timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
    };
    const taskResult = {
      id: "task-result", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "task",
      timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1",
    };
    const childEntries = Array.from({ length: 23 }, (_, index) => ({
      id: `child-${index}`, agentId: "subagent:child", kind: "tool", eventType: "tool.completed",
      label: `child_tool_${index}`, turn: 1, contextId: `context:sub:${index}`, runId: "run-1",
      timestamp: new Date(Date.UTC(2026, 11, 4, 11, 0, index)).toISOString(),
    }));
    const subIndex = {
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T11:30:00.000Z",
      agents: [
        { id: "main:s", label: "Main" },
        { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" },
      ],
      entries: [taskCall, taskResult, ...childEntries],
      warnings: [],
    };
    const subRequest = (index: number) => index === 0
      ? { id: `context:sub:${index}`, agentId: "subagent:child", missing: true }
      : { id: `context:sub:${index}`, agentId: "subagent:child", turn: 1, rows: [] };
    const firstPage = [subRequest(0), ...Array.from({ length: 20 }, (_, offset) => subRequest(offset + 3))];
    const earlierPage = [subRequest(1), subRequest(2)];
    const stub = new StubClient()
      .reply(subIndex)
      .reply({ schemaVersion: 1, sessionId: "s", requests: [{ id: "context:one", agentId: "main:s", turn: 1, first: true, rows: [] }] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: firstPage })
      .reply({ schemaVersion: 1, sessionId: "s", requests: earlierPage });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => {
        view.root.findAll((node) => node.props?.className === "trajectory-expand")[0]!
          .props.onClick({ stopPropagation: () => undefined });
      });
      await settle();
      const missingRows = subRows(view).filter((node) => node.props["data-kind"] === "missing");
      assert.equal(missingRows.length, 1, "the missing sub-agent request is surfaced");
      assert.ok(markup(view).includes(TEXT.trajectoryView.missingRow(1)), "the notice names the sub-agent's request 1");
      assert.equal(buttonWith(view, TEXT.trajectoryView.loadEarlier).length, 1,
        "the sub-agent's earlier page is still offered");

      await act(async () => { buttonWith(view, TEXT.trajectoryView.loadEarlier)[0]!.props.onClick(); });
      await settle();
      assert.equal(stub.calls.length, 4, "one earlier page was enough");
      const earlierIds = split(stub.calls[3]!).query.get("ids") ?? "";
      assert.equal(earlierIds, "context:sub:1,context:sub:2", "the earlier page crosses the resolved missing request");
      assert.ok(markup(view).includes("child_tool_2"), "the other earlier sub-agent requests were loaded");
      assert.equal(buttonWith(view, TEXT.trajectoryView.loadEarlier).length, 0,
        "the sub-agent's earlier control disappears once every request is resolved");
      assert.equal(subRows(view).filter((node) => node.props["data-kind"] === "missing").length, 1,
        "the missing sub-agent request stays visible");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("re-reads a running session and appends the records that landed", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const landed = {
      id: "entry-a2", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "write_file",
      timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one", preview: "write_file b.cif",
    };
    const nextIndex = { ...index, entries: [...index.entries, landed] };
    const stub = new StubClient().reply(index).reply(inputs).reply(nextIndex);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={30} running sessionId="s" />);
    });
    try {
      await settle();
      assert.equal(markup(view).includes("write_file"), false);
      await act(async () => { context.mock.timers.tick(30); });
      await settle();
      assert.match(markup(view), /write_file/);
      assert.equal(rows(view, "tool").length, 2, "the new call is drawn beside the recorded one");
      assert.ok(stub.calls.length >= 3, "the board asked again without a refresh click");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("stops reading once the session is no longer running", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const stub = new StubClient().reply(index).reply(inputs).reply(index).reply(index);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={20} running sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { context.mock.timers.tick(20); });
      await settle();
      const beforeStop = stub.calls.length;
      await act(async () => {
        view.update(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={20} running={false} sessionId="s" />);
      });
      await settle();
      const afterStop = stub.calls.length;
      assert.equal(afterStop, beforeStop + 1, "one final read after the run ended");
      await act(async () => { context.mock.timers.tick(120); });
      await settle();
      assert.equal(stub.calls.length, afterStop, "and no more");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("re-reads the detail of a selected record that has not ended", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const toolEntry = {
      id: "entry-t1", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "bash",
      timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:one",
    };
    const detail = (result: string) => ({
      entry: toolEntry, value: { result }, context: { input: {}, blocks: [], assembly: {}, state: {} },
    });
    const liveIndex = { ...index, entries: index.entries.map((entry) => entry.id === "entry-t1" ? toolEntry : entry) };
    // The refreshed detail lands after a render, as a real request does, so a
    // controller torn down by this tick would abort it and the test would fail.
    let deliverDetail!: (value: unknown) => void;
    const delayed = new Promise<unknown>((resolve) => { deliverDetail = resolve; });
    const stub = new StubClient().reply(liveIndex).reply(inputs).reply(detail("partial")).reply(liveIndex).reply(delayed);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={120} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "tool")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.raw)[0]!.props.onClick(); });
      assert.match(markup(view), /partial/);
      // Only now does the run report itself: the board starts reading, and the
      // selected record that has not ended gets its detail again.
      await act(async () => {
        view.update(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={120} running sessionId="s" />);
      });
      await act(async () => { context.mock.timers.tick(120); });
      await settle();
      const details = stub.calls.filter((call) => split(call).pathname.endsWith("/trajectory/detail"));
      assert.equal(details.length, 2, "the selected record was read again");
      assert.equal(split(details[1]!).query.get("id"), "entry-t1");
      await act(async () => { deliverDetail(detail("still running")); });
      await settle();
      assert.match(markup(view), /still running/);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("updates the selected row when its record ends during a tick", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const runningEntry = {
      id: "entry-t1", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "bash",
      timestamp: "2026-12-04T10:00:03.000Z", turn: 1, contextId: "context:one",
    };
    const endedEntry = { ...runningEntry, eventType: "tool.completed", endTime: "2026-12-04T10:00:05.000Z" };
    const liveIndex = (entry: typeof runningEntry) => ({
      ...index, entries: index.entries.map((candidate) => candidate.id === "entry-t1" ? entry : candidate),
    });
    const detail = (result: string) => ({
      entry: runningEntry, value: { result }, context: { input: {}, blocks: [], assembly: {}, state: {} },
    });
    const stub = new StubClient()
      .reply(liveIndex(runningEntry)).reply(inputs).reply(detail("running"))
      .reply(liveIndex(endedEntry)).reply(detail("done"));
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={120} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "tool")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.raw)[0]!.props.onClick(); });
      await act(async () => {
        view.update(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={120} running sessionId="s" />);
      });
      await act(async () => { context.mock.timers.tick(120); });
      await settle();
      // Replacing the row must not reset the panel the reader has open.
      assert.equal(buttonWith(view, TEXT.trajectoryView.inspector.raw)[0]!.props["aria-selected"], true);
      assert.match(markup(view), /done/);
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.overview)[0]!.props.onClick(); });
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.ended));
      assert.match(markup(view), /2\.0 s/);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("reads once more when the run ends", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const tick = { id: "entry-tick", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "tick_record", timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one" };
    const final = { id: "entry-final", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "final_record", timestamp: "2026-12-04T10:00:07.000Z", turn: 1, contextId: "context:one" };
    const stub = new StubClient();
    let phase: "initial" | "tick" | "final" = "initial";
    let indexReads = 0;
    let deliverFinal!: (value: unknown) => void;
    const finalResponse = new Promise<unknown>((resolve) => { deliverFinal = resolve; });
    // Route by endpoint and explicit phase: detail/row reads must never consume
    // a response intended for a poll, regardless of React's scheduling order.
    context.mock.method(stub, "request", <T,>(path: string): Promise<T> => {
      const pathname = new URL(path, "http://fixture").pathname;
      if (pathname.endsWith("/trajectory/input-rows")) return Promise.resolve(inputs as T);
      if (pathname.endsWith("/trajectory/detail")) return Promise.resolve(detail as T);
      assert.equal(pathname, "/api/sessions/s/trajectory");
      indexReads++;
      if (phase === "final") return finalResponse as Promise<T>;
      return Promise.resolve((phase === "tick" ? { ...index, entries: [...index.entries, tick] } : index) as T);
    });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={40} running sessionId="s" />);
    });
    try {
      await settle();
      assert.equal(indexReads, 1, "initial read completed before polling");
      phase = "tick";
      await act(async () => { context.mock.timers.tick(40); });
      await settle();
      assert.equal(indexReads, 2, "exactly one running poll");
      assert.match(markup(view), /tick_record/);
      assert.equal(markup(view).includes("final_record"), false);
      phase = "final";
      await act(async () => {
        view.update(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={40} running={false} sessionId="s" />);
      });
      assert.equal(indexReads, 3, "ending the run starts its final read");
      assert.equal(markup(view).includes("final_record"), false, "the final response is still pending");
      await act(async () => { deliverFinal({ ...index, entries: [...index.entries, tick, final] }); });
      await settle();
      assert.match(markup(view), /final_record/);
      await act(async () => { context.mock.timers.tick(1_000); });
      assert.equal(indexReads, 3, "no further polling after the final read");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("keeps polling when the first request-rows read fails", async (context) => {
    context.mock.timers.enable({ apis: ["setInterval"] });
    const late = { id: "entry-late", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "late_record", timestamp: "2026-12-04T10:00:06.000Z", turn: 1, contextId: "context:one" };
    const stub = new StubClient()
      .reply(index)
      .fail(new Error("rows unavailable"))
      .reply({ ...index, entries: [...index.entries, late] })
      .reply(inputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} pollMs={30} running sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { context.mock.timers.tick(30); });
      await settle();
      assert.match(markup(view), /late_record/, "the tick recovered without the first batch");
      assert.equal(markup(view).includes(TEXT.trajectoryView.errors.inputs), false, "the recovered read cleared the banner");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows the system prompt and every tool definition from the request snapshot", async () => {
    const detail = {
      entry,
      value: { result: "answer" },
      context: {
        input: { systemPrompt: "Rules for the run.", history: [], tools: [{ name: "run_shell", description: "Run a command." }] },
        blocks: [], assembly: {}, state: {},
      },
    };
    const stub = new StubClient().reply(index).reply(inputs).reply(detail);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "system")[0]!.props.onClick(); });
      await settle();
      assert.ok(buttonWith(view, TEXT.trajectoryView.inspector.systemPrompt).length > 0);
      assert.ok(buttonWith(view, TEXT.trajectoryView.inspector.toolList).length > 0);
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.systemPrompt)[0]!.props.onClick(); });
      assert.match(markup(view), /Rules for the run\./);
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.toolList)[0]!.props.onClick(); });
      assert.match(markup(view), /run_shell/);
      assert.match(markup(view), /Run a command\./);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows a user's own words and an assistant message's text", async () => {
    const detail = {
      entry,
      value: { assistantMessage: { anthropic_content: [{ type: "text", text: "Full answer." }] } },
      context: { input: { systemPrompt: "", history: [{ role: "user", content: "question one" }], tools: [] }, blocks: [], assembly: {}, state: {} },
    };
    const stub = new StubClient().reply(index).reply(inputs).reply(detail).reply(detail);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "user")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.content)[0]!.props.onClick(); });
      assert.match(markup(view), /question one/);
      await act(async () => { rows(view, "assistant")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.preview)[0]!.props.onClick(); });
      assert.match(markup(view), /Full answer\./);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows a tool's arguments, result, schema and timing", async () => {
    const toolEntry = { ...index.entries[1]!, label: "bash · turn 1" };
    const detail = {
      entry: toolEntry,
      value: { trace: { id: "c1", name: "bash", args: { command: "ls" } } },
      context: { input: { systemPrompt: "", history: [], tools: [{ name: "bash", description: "Run bash." }] }, blocks: [], assembly: {}, state: {} },
    };
    const resultDetail = {
      entry: index.entries[2],
      value: { trace: { id: "c1", name: "bash", output: "a.txt" } },
      context: { input: { systemPrompt: "", history: [], tools: [] }, blocks: [], assembly: {}, state: {} },
    };
    // The completion read fails here; the row's own recorded preview is still
    // the result, so it must be shown instead of an error or "no result".
    const stub = new StubClient().reply(index).reply(inputs).reply(detail).fail(new Error("missing"));
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "tool")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.args)[0]!.props.onClick(); });
      assert.match(markup(view), /command/);
      assert.match(markup(view), /ls/);
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.result)[0]!.props.onClick(); });
      await settle();
      assert.match(markup(view), /"ok"/, "the recorded preview is the result");
      assert.equal(markup(view).includes(TEXT.trajectoryView.inspector.noResult), false, "the recorded preview is the fallback");
      assert.equal(markup(view).includes(TEXT.trajectoryView.errors.detail), false, "a failed read does not hide the preview");
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.schema)[0]!.props.onClick(); });
      assert.match(markup(view), /Run bash\./);
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.timing)[0]!.props.onClick(); });
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.started));
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("says the result is loading while its completion read is pending", async () => {
    const toolEntry = { ...index.entries[1]!, label: "bash · turn 1" };
    const detail = {
      entry: toolEntry,
      value: { trace: { id: "c1", name: "bash", args: { command: "ls" } } },
      context: { input: { systemPrompt: "", history: [], tools: [{ name: "bash", description: "Run bash." }] }, blocks: [], assembly: {}, state: {} },
    };
    // The completion read never settles; the tab must keep saying it is
    // loading instead of claiming nothing was recorded.
    const stub = new StubClient().reply(index).reply(inputs).reply(detail).reply(new Promise<never>(() => undefined));
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "tool")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.result)[0]!.props.onClick(); });
      await settle();
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.loading));
      assert.equal(markup(view).includes(TEXT.trajectoryView.inspector.noResult), false, "a pending read is not a missing result");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("an unpaired tool completion shows its name before the output, not the output twice", async () => {
    const completion = {
      id: "entry-done", agentId: "main:s", kind: "tool", eventType: "tool.completed", label: "bash",
      timestamp: "2026-12-04T10:00:04.000Z", turn: 1, contextId: "context:one", callId: "missing",
      preview: "lattice", resultPreview: "lattice",
    };
    const stub = new StubClient()
      .reply({ ...index, entries: [completion] })
      .reply(inputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      assert.match(markup(view), /bash → lattice/);
      assert.equal(markup(view).includes("lattice → lattice"), false);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("lets Escape leave the request dot instead of swallowing it", async () => {
    const stub = client();
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      const dots = view.root.findAll((node) => node.props?.className === "trajectory-request-dot");
      assert.equal(dots.length, 1);
      let escapeStopped = false;
      let enterStopped = false;
      dots[0]!.props.onKeyDown({ key: "Escape", stopPropagation: () => { escapeStopped = true; } });
      dots[0]!.props.onKeyDown({ key: "Enter", stopPropagation: () => { enterStopped = true; } });
      assert.equal(escapeStopped, false, "Escape must reach the window handler");
      assert.equal(enterStopped, true, "Enter is the row's activation key");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("finds a request boundary by its number", async () => {
    const twoRequests = {
      ...index,
      entries: [
        { ...index.entries[0]!, id: "entry-one", contextId: "context:one" },
        { ...index.entries[0]!, id: "entry-two", contextId: "context:two", turn: 2, timestamp: "2026-12-04T10:01:00.000Z" },
      ],
    };
    const twoInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [
        {
          id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "rules",
          toolCount: 1, messageCount: 1, rows: [{ kind: "user", text: "first question", position: 0 }],
        },
        {
          id: "context:two", agentId: "main:s", turn: 2, systemPrompt: "rules",
          toolCount: 1, messageCount: 1, rows: [{ kind: "user", text: "second question", position: 0 }],
        },
      ],
    };
    const stub = new StubClient().reply(twoRequests).reply(twoInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      assert.equal(searchInput(view).props.title, TEXT.trajectoryView.searchPlaceholder);
      await type(view, "请求 2");
      assert.equal(searchInput(view).props.title, "请求 2");
      assert.match(markup(view), /second question/);
      assert.equal(markup(view).includes("first question"), false);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows a prompt/tool update and the recorded request options", async () => {
    const firstEntry = { ...entry, id: "entry-one", contextId: "context:one" };
    const secondEntry = { ...entry, id: "entry-two", contextId: "context:two", timestamp: "2026-12-04T10:01:00.000Z" };
    const updateIndex = {
      ...index,
      entries: [firstEntry, secondEntry],
    };
    const updateInputs = {
      schemaVersion: 1 as const, sessionId: "s",
      requests: [
        {
          id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "old rules",
          toolCount: 1, messageCount: 1, rows: [{ kind: "user" as const, text: "q1", position: 0 }],
        },
        {
          id: "context:two", agentId: "main:s", turn: 2, systemPrompt: "new rules",
          systemChanged: true, toolsChanged: true, previousEntryId: "entry-one",
          requestConfig: { model: "test-model", thinkingEffort: "high" },
          toolCount: 1, messageCount: 1, rows: [{ kind: "user" as const, text: "q2", position: 0 }],
        },
      ],
    };
    const currentDetail = {
      entry: secondEntry,
      value: { result: "answer" },
      context: {
        input: { systemPrompt: "new rules", history: [], tools: [{ name: "new_tool", description: "New." }] },
        blocks: [], assembly: {}, state: {},
      },
    };
    const previousDetail = {
      entry: firstEntry,
      value: { result: "old answer" },
      context: {
        input: { systemPrompt: "old rules", history: [], tools: [{ name: "old_tool", description: "Old." }] },
        blocks: [], assembly: {}, state: {},
      },
    };
    const stub = new StubClient().reply(updateIndex).reply(updateInputs).reply(currentDetail).reply(previousDetail);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "update")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.update)[0]!.props.onClick(); });
      const painted = markup(view);
      assert.match(painted, /old rules/);
      assert.match(painted, /new rules/);
      assert.match(painted, /old_tool/);
      assert.match(painted, /new_tool/);
      await act(async () => { requestDots(view)[1]!.props.onClick({ stopPropagation: () => undefined }); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.options)[0]!.props.onClick(); });
      assert.match(markup(view), /test-model/);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("does not invent a diff when the previous request cannot be read", async () => {
    const currentEntry = { ...entry, id: "entry-two", contextId: "context:two" };
    const updateIndex = { ...index, entries: [entry, currentEntry] };
    const updateInputs = {
      schemaVersion: 1 as const, sessionId: "s",
      requests: [
        { id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "old", toolCount: 1, messageCount: 1, rows: [] },
        {
          id: "context:two", agentId: "main:s", turn: 2, systemPrompt: "new", previousEntryId: "entry-one",
          systemChanged: true, toolsChanged: true, toolCount: 1, messageCount: 1,
          rows: [{ kind: "user" as const, text: "q", position: 0 }],
        },
      ],
    };
    const currentDetail = {
      entry: currentEntry,
      value: { result: "answer" },
      context: { input: { systemPrompt: "new", history: [], tools: [{ name: "new_tool" }] }, blocks: [], assembly: {}, state: {} },
    };
    const stub = new StubClient().reply(updateIndex).reply(updateInputs).reply(currentDetail).fail(new Error("missing"));
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "update")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.update)[0]!.props.onClick(); });
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.comparisonUnavailable));
      assert.equal(markup(view).includes("new_tool"), false, "no tool is reported as added against nothing");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("does not invent a diff when the current request cannot be read", async () => {
    const currentEntry = { ...entry, id: "entry-two", contextId: "context:two" };
    const updateIndex = { ...index, entries: [entry, currentEntry] };
    const updateInputs = {
      schemaVersion: 1 as const, sessionId: "s",
      requests: [
        { id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "old", toolCount: 1, messageCount: 1, rows: [] },
        {
          id: "context:two", agentId: "main:s", turn: 2, systemPrompt: "new", previousEntryId: "entry-one",
          systemChanged: true, toolsChanged: true, toolCount: 1, messageCount: 1,
          rows: [{ kind: "user" as const, text: "q", position: 0 }],
        },
      ],
    };
    const stub = new StubClient().reply(updateIndex).reply(updateInputs).fail(new Error("current")).fail(new Error("previous"));
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "update")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.update)[0]!.props.onClick(); });
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.inspector.comparisonUnavailable));
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows the recorded summary of a compacted request", async () => {
    const compactedInputs = {
      ...inputs,
      requests: [{
        ...inputs.requests[0]!,
        rows: [
          { kind: "compacted" as const, text: "## Primary request and intent\nsummary one\n## Next step\nlattice", messages: 2, pruned: 1 },
          { kind: "user" as const, text: "question one", position: 1 },
        ],
      }],
    };
    const stub = new StubClient().reply(index).reply(compactedInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" title="Demo" />);
    });
    try {
      await settle();
      const compactedRow = rows(view, "compacted")[0]!;
      const rowText = compactedRow.findAll((node) => node.props?.className === "trajectory-text").map((node) => node.children.join("")).join(" ");
      assert.match(rowText, /summary one/);
      assert.equal(rowText.includes("## Primary"), false, "the row skips the Markdown heading");
      await act(async () => { compactedRow.props.onClick(); });
      await settle();
      assert.match(markup(view), /summary one/);
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.compactedRow(2, 1)));
      assert.equal(buttonWith(view, TEXT.trajectoryView.inspector.content)[0]!.props["aria-selected"], true,
        "a compacted row opens on its content");
      assert.match(markup(view), /summary one/);
      await type(view, "lattice");
      assert.equal(rows(view, "compacted").length, 1, "a body line outside the row preview is searchable");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("unwraps a native prompt by its payload, not the sentence above it", async () => {
    const envelope = 'A message arrived:\n{"source": "tui", "type": "user input", "content": "run it"}';
    const wrappedInputs = {
      ...inputs,
      requests: [{ ...inputs.requests[0]!, rows: [{ kind: "user", text: "run it", position: 0 }] }],
    };
    const detail = {
      entry,
      value: { result: "answer" },
      context: { input: { systemPrompt: "", history: [{ role: "user", content: envelope }], tools: [] }, blocks: [], assembly: {}, state: {} },
    };
    const stub = new StubClient().reply(index).reply(wrappedInputs).reply(detail);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { rows(view, "user")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.content)[0]!.props.onClick(); });
      assert.match(markup(view), /run it/);
      assert.equal(markup(view).includes("A message arrived"), false);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("labels a client-sent turn by its origin instead of with the reader's role", async () => {
    // A continuation reaches the model as a user message, and the board draws
    // model input. Labelling it "用户" would claim the reader wrote it, so the
    // row's own origin decides the label; a typed row keeps the user label.
    const entries = [{ id: "entry-a1", agentId: "main:s", kind: "output", eventType: "model.completed",
      label: "model.completed", timestamp: "2026-12-04T10:00:02.000Z", turn: 1, contextId: "context:one" }];
    const stub = new StubClient()
      .reply({ schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
        agents: [{ id: "main:s", label: "Main" }], entries, warnings: [] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: [{
        id: "context:one", agentId: "main:s", turn: 1, first: true,
        rows: [
          { kind: "user", text: "typed question", position: 0 },
          { kind: "user", text: "继续步骤 1/4。", position: 1, clientOrigin: "auto_continue" },
        ],
      }] })
      .reply({ entry: entries[0], value: {}, context: { input: { history: [] } } });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      const labels = view.root.findAll((node) => node.props?.className === "trajectory-kind"
        && node.props["data-kind"] === "user").map((node) => node.children.join(""));
      assert.deepEqual(labels, [TEXT.trajectoryView.kind.user, TEXT.trajectoryView.kind.clientContinuation]);
      assert.ok(markup(view).includes("继续步骤 1/4。"), "the turn itself is still on the board");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("marks the requests that sit between the first page and the loaded tail", async () => {
    const entries = Array.from({ length: 25 }, (_, index) => ({
      id: `entry-${index}`, agentId: "main:s", kind: "output", eventType: "model.completed",
      label: "model.completed", timestamp: new Date(Date.UTC(2026, 11, 4, 10, 0, index)).toISOString(),
      turn: index + 1, contextId: `context:${index}`,
    }));
    const requests = Array.from({ length: 25 }, (_, index) => ({
      id: `context:${index}`, agentId: "main:s", turn: index + 1, rows: [{ kind: "user", text: `q${index}`, position: 0 }],
    }));
    const stub = new StubClient()
      .reply({ schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T11:00:00.000Z",
        agents: [{ id: "main:s", label: "Main" }], entries, warnings: [] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: [requests[0]!, ...requests.slice(5)] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: requests.slice(0, 5) });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.gapRows(5)));
      assert.equal(rows(view, "system").length, 1, "the header still shows request 1's prompt row");
      const gapRow = view.root.findAll((node) => node.props?.className === "trajectory-row trajectory-status-row trajectory-gap")[0];
      assert.ok(gapRow, "the gap row stands above the loaded history");
      const load = gapRow.findAll((node) => node.type === "button")[0]!;
      await act(async () => { load.props.onClick(); });
      await settle();
      assert.equal(markup(view).includes(TEXT.trajectoryView.gapRows(5)), false, "loading the page closes the gap");
      assert.equal(stub.calls.length, 3);
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("surfaces a missing snapshot naming its request and finishes earlier paging past it", async () => {
    const entries = Array.from({ length: 25 }, (_, index) => ({
      id: `entry-${index}`, agentId: "main:s", kind: "output", eventType: "model.completed",
      label: "model.completed", timestamp: new Date(Date.UTC(2026, 11, 4, 10, 0, index)).toISOString(),
      turn: 1, contextId: `context:${index}`,
    }));
    const requests = Array.from({ length: 25 }, (_, index) => index === 9
      ? { id: `context:${index}`, agentId: "main:s", missing: true }
      : {
        id: `context:${index}`, agentId: "main:s", turn: 1,
        rows: [{ kind: "user", text: `q${index}`, position: 0 }],
      });
    const stub = new StubClient()
      .reply({ schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T11:00:00.000Z",
        agents: [{ id: "main:s", label: "Main" }], entries, warnings: [] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: [requests[0]!, ...requests.slice(5)] })
      .reply({ schemaVersion: 1, sessionId: "s", requests: requests.slice(0, 5) });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      assert.match(markup(view), new RegExp(TEXT.trajectoryView.gapRows(5)));
      assert.equal(rows(view, "missing").length, 1, "the missing request is drawn, not silently dropped");
      assert.ok(markup(view).includes(TEXT.trajectoryView.missingRow(10)), "the notice names request 10");
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-timeline-earlier").length, 1,
        "earlier paging is still offered while the gap remains");

      const gapRow = view.root.findAll((node) => node.props?.className === "trajectory-row trajectory-status-row trajectory-gap")[0];
      assert.ok(gapRow, "the gap row stands above the loaded history");
      const load = gapRow.findAll((node) => node.type === "button")[0]!;
      await act(async () => { load.props.onClick(); });
      await settle();

      assert.equal(rows(view, "missing").length, 1, "the missing request stays visible after loading earlier rows");
      assert.equal(markup(view).includes(TEXT.trajectoryView.gapRows(5)), false, "the gap closes");
      assert.equal(view.root.findAll((node) => node.props?.className === "trajectory-timeline-earlier").length, 0,
        "the timeline earlier control disappears once all earlier requests are resolved");
      assert.equal(buttonWith(view, TEXT.trajectoryView.loadEarlier).length, 0,
        "no load-earlier control remains to loop on the missing id");
      assert.equal(stub.calls.length, 3, "only the initial page and one earlier page were read");
      const earlierCall = stub.calls[2]!;
      const earlierIds = split(earlierCall).query.get("ids") ?? "";
      assert.equal(earlierIds.includes("context:9"), false, "the missing id is not requested again");
      assert.ok(markup(view).includes("q0"), "the other earlier requests were loaded");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows a duration on every row and splits a model call's wall clock", async () => {
    const stub = new StubClient().reply(timedIndex).reply(timedInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      // One column, one unit: the reply is measured on the request that made
      // it, so the cell is the model call's wall clock (10:00:00 → 10:00:03).
      const reply = timeCell(view, "assistant");
      assert.equal(reply.text, "3.0 s", "a model reply shows its request's span");
      assert.equal(timeCell(view, "tool").text, "2.0 s", "a tool call keeps its own span");
      assert.equal(timeCell(view, "system").text, "—", "a row without an end shows a dash");
      assert.equal(timeCell(view, "user").text, "—", "an input row without an end shows a dash");
      for (const kind of ["system", "user", "assistant", "tool"]) {
        assert.doesNotMatch(timeCell(view, kind).text, /\d{1,2}:\d{2}:\d{2}/u, `${kind} cell is not a clock`);
      }
      // The clock is still readable, and the split sits in the hover text where
      // the 88 px column cannot show it.
      assert.match(reply.title ?? "", /\d{1,2}:\d{2}:\d{2}/u, "the cell title keeps the localized start");
      assert.match(reply.title ?? "", new RegExp(TEXT.trajectoryView.inspector.firstOutput), "the title names the first-output wait");
      assert.match(reply.title ?? "", /1\.0 s/u, "the first output is the 10:00:01 thinking delta");
      assert.match(reply.title ?? "", /2\.0 s/u, "generation is the rest of the call");

      // The inspector reads the same numbers from the same row.
      await act(async () => { rows(view, "assistant")[0]!.props.onClick(); });
      await settle();
      assert.equal(field(view, TEXT.trajectoryView.inspector.duration), reply.text,
        "the inspector's duration equals the cell");
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.timing)[0]!.props.onClick(); });
      const total = field(view, TEXT.trajectoryView.inspector.duration);
      const first = field(view, TEXT.trajectoryView.inspector.firstOutput);
      const generate = field(view, TEXT.trajectoryView.inspector.generation);
      assert.equal(total, "3.0 s");
      assert.equal(first, "1.0 s", "the thinking channel counts as the first output");
      assert.equal(generate, "2.0 s");
      assert.ok(Math.abs(millisecondsOf(first) + millisecondsOf(generate) - millisecondsOf(total)) <= 1,
        "the two halves add up to the call's wall clock");
      assert.match(markup(view), /\d{1,2}:\d{2}:\d{2}/u, "the inspector keeps the readable clock too");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("shows a dash, not a failure, for a trajectory with no end time and no delta packets", async () => {
    const oldEntry = { ...entry, timestamp: null };
    const stub = new StubClient()
      .reply({ ...timedIndex, entries: [oldEntry], warnings: [] })
      .reply({ ...timedInputs });
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      const reply = timeCell(view, "assistant");
      assert.equal(reply.text, "—", "an old reply has no span, so it shows a dash");
      assert.equal(reply.title, undefined, "with no recorded time there is nothing to hover");
      await act(async () => { rows(view, "assistant")[0]!.props.onClick(); });
      await settle();
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.timing)[0]!.props.onClick(); });
      assert.equal(field(view, TEXT.trajectoryView.inspector.duration), "—");
      assert.equal(field(view, TEXT.trajectoryView.inspector.firstOutput), "—", "the split has no data to report");
      assert.equal(field(view, TEXT.trajectoryView.inspector.generation), "—");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });

  it("reads an expanded sub-agent reply's duration from that sub-agent's request", async () => {
    const subAgent = { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" };
    const taskCall = {
      id: "task-call", agentId: "main:s", kind: "tool", eventType: "tool.started", label: "task",
      timestamp: "2026-12-04T10:00:01.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1",
      requestExecutionId: "run-1", callId: "task-1",
    };
    const subIndex = {
      schemaVersion: 1, sessionId: "s", capturedAt: "2026-12-04T10:05:00.000Z",
      agents: [{ id: "main:s", label: "Main" }, subAgent],
      entries: [
        { id: "context:one", agentId: "main:s", kind: "input", eventType: "context.captured", label: "model.input", timestamp: "2026-12-04T10:00:00.000Z", turn: 1, contextId: "context:one", runId: "agent-run-1" },
        taskCall,
        { id: "context:sub", agentId: subAgent.id, kind: "input", eventType: "context.captured", label: "model.input", timestamp: "2026-12-04T10:00:00.000Z", turn: 1, contextId: "context:sub", runId: "run-1" },
        { id: "child-think", agentId: subAgent.id, kind: "output", eventType: "assistant.thinking.delta", label: "assistant.thinking.delta", timestamp: "2026-12-04T10:00:02.000Z", endTime: "2026-12-04T10:00:02.500Z", turn: 1, contextId: "context:sub", runId: "run-1" },
        { id: "child-out", agentId: subAgent.id, kind: "output", eventType: "model.completed", label: "model.completed", timestamp: "2026-12-04T10:00:04.000Z", turn: 1, contextId: "context:sub", runId: "run-1" },
      ],
      warnings: [],
    };
    const mainInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{ id: "context:one", agentId: "main:s", turn: 1, first: true, systemPrompt: "rules", toolCount: 1, messageCount: 2, rows: [] }],
    };
    const childInputs = {
      schemaVersion: 1, sessionId: "s",
      requests: [{
        id: "context:sub", agentId: subAgent.id, turn: 1, first: true, systemPrompt: "child rules", toolCount: 1, messageCount: 3,
        rows: [{ kind: "user", text: "核查这个结构", position: 0 }],
      }],
    };
    const stub = new StubClient().reply(subIndex).reply(mainInputs).reply(childInputs);
    const host = keyboardHost();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<Trajectory client={stub.asClient()} onClose={() => undefined} sessionId="s" />);
    });
    try {
      await settle();
      await act(async () => { view.root.findAll((node) => node.props?.className === "trajectory-expand")[0]!.props.onClick({ stopPropagation: () => undefined }); });
      await settle();
      const reply = subRows(view).find((node) => node.props["data-kind"] === "assistant");
      assert.ok(reply !== undefined, "the sub-agent reply is drawn inside its section");
      const cell = reply.findAll((node) => node.props?.className === "trajectory-time")[0]!;
      assert.equal(cell.children.join(""), "4.0 s", "the sub reply is measured on its own request (10:00:00 → 10:00:04)");
      assert.match(cell.props.title ?? "", /2\.0 s/u, "its title carries the same split the inspector shows");

      await act(async () => { reply.props.onClick(); });
      await settle();
      assert.equal(field(view, TEXT.trajectoryView.inspector.duration), "4.0 s",
        "the inspector resolves the sub-agent's request, not the main one");
      await act(async () => { buttonWith(view, TEXT.trajectoryView.inspector.timing)[0]!.props.onClick(); });
      assert.equal(field(view, TEXT.trajectoryView.inspector.duration), "4.0 s");
      assert.equal(field(view, TEXT.trajectoryView.inspector.firstOutput), "2.0 s");
      assert.equal(field(view, TEXT.trajectoryView.inspector.generation), "2.0 s");
    } finally {
      await act(async () => { view.unmount(); });
      host.restore();
    }
  });
});
