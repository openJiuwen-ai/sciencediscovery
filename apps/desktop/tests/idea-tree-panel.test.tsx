// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type { IdeaResearchView, IdeaTreeNode } from "@sciencediscovery/schema";
import { IdeaResearchPanel } from "../src/views/idea/IdeaResearchPanel.js";
import { TEXT } from "../src/text.js";

const t = TEXT.ideaTree;

function view(
  status = "running",
  objective = "提升膜通量",
  researchPatch: Partial<IdeaResearchView["research"]> = {},
) {
  return {
    research: {
      id: "research-1", objective, status, phase: "ideate", round: 1,
      batch: [], batchCompleted: 0, tokens: 0, usageKnown: false, reason: null, modelId: "m",
      currentNodeId: null,
      settings: { maxRounds: 3, candidatesPerRound: 2, maxSearchRounds: 2, maxNodes: 20, maxDepth: 3, maxActiveDirections: 2, pruneThreshold: 0.2, maxTokens: null },
      ...researchPatch,
    },
    graph: { edges: [], nodes: [], objective, revision: 1, treeId: "tree-1", updatedAt: "2026-11-18T00:00:00Z" },
  };
}

function fakeClient(options: {
  unavailable?: boolean;
  streamBody?: string;
  objective?: string;
  status?: string;
  researchPatch?: Partial<IdeaResearchView["research"]>;
} = {}) {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  const stub = {
    calls,
    request: async (path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) as { operation: string } : undefined;
      calls.push({ path, method: init?.method ?? "GET", body });
      if (options.unavailable) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      if (body?.operation === "pause") return view("paused", options.objective);
      return view(options.status ?? "running", options.objective, options.researchPatch);
    },
    fetchStream: async () => new Response(options.streamBody ?? "", { status: 200, headers: { "content-type": "text/event-stream" } }),
  };
  return stub as unknown as ApiClient & { calls: typeof calls };
}

async function flush(times = 10): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await Promise.resolve();
}

test("the panel renders the persisted research it was opened on", async () => {
  const api = fakeClient();
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(panel.toJSON());
  assert.match(text, /提升膜通量/);
  assert.match(text, /构思方向与改进/);
  assert.match(text, /token 用量未上报/);
  panel.unmount();
});

test("the progress line localizes every engine phase and assessor id, never the raw token", async () => {
  const template = {
    id: "scientific-hypothesis-general/v1",
    label: "通用科研假设探索",
    assessors: [{ id: "scientificValidity", label: "科学合理性" }],
  };
  const cases: Array<[string, string]> = [
    ["ideate", "构思方向与改进"],
    ["select_directions", "选择研究方向"],
    ["design", "设计候选"],
    ["aggregate", "聚合评估"],
    ["propagate", "汇总研究发现"],
    ["complete", "已完成"],
    ["scientificValidity", "科学合理性"],
  ];
  for (const [phase, label] of cases) {
    const api = fakeClient({ researchPatch: { phase, template } });
    let panel!: ReactTestRenderer;
    await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
    await act(async () => { await flush(); });
    const text = JSON.stringify(panel.toJSON());
    assert.ok(text.includes(label), `${phase} is localized in the progress line`);
    assert.equal(text.includes(phase), false, `${phase} is not printed raw`);
    panel.unmount();
  }
});

test("the panel header shows the whole objective the transcript card shortened", async () => {
  const objective = "评估不同预处理工艺对水处理膜通量衰减的影响并给出最优参数组合与运行条件";
  const api = fakeClient({ objective });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const headings = panel.root.findAll((node) => node.type === "h2");
  assert.equal(String(headings[0]!.children.join("")), objective);
  panel.unmount();
});


/** The part of a keydown the panel reads, plus what a claiming sheet does to it. */
interface KeydownLike { defaultPrevented: boolean; key: string; preventDefault: () => void }

/** A document that records the panel's keydown listener. The renderer needs no
 *  DOM, and the panel only asks for one listener, and only while it is full
 *  screen, so this is the whole surface the Escape rule uses. */
function fakeDocument() {
  const listeners = new Set<(event: KeydownLike) => void>();
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    addEventListener: (_type: string, listener: (event: KeydownLike) => void) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: (event: KeydownLike) => void) => { listeners.delete(listener); },
  };
  return {
    listeners,
    press(key: string): KeydownLike {
      const event: KeydownLike = {
        defaultPrevented: false,
        key,
        preventDefault: () => { event.defaultPrevented = true; },
      };
      for (const listener of listeners) listener(event);
      return event;
    },
    restore(): void { (globalThis as { document?: unknown }).document = previous; },
  };
}

function rootSection(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "section" && node.props["aria-label"] === t.heading)[0]!;
}

function headerActions(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "div" && node.props.className === "idea-panel-header-actions")[0];
}

function hasClass(node: { props: { className?: unknown } }, name: string): boolean {
  return String(node.props.className ?? "").split(" ").includes(name);
}

/** Found by its own class rather than by its words, so the baseline failure says
 *  the control is missing instead of matching some other button. */
function fullscreenToggle(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "button" && hasClass(node, "idea-task-fullscreen"))[0];
}

test("the header offers full screen beside the close button, in one actions wrapper", async () => {
  const api = fakeClient();
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(React.createElement(IdeaResearchPanel, {
      client: api,
      onClose: () => undefined,
      researchId: "research-1",
      sessionId: "s1",
    }));
  });
  await act(async () => { await flush(); });

  const actions = headerActions(panel);
  assert.ok(actions, "the header groups its controls in an actions wrapper");
  const toggle = fullscreenToggle(panel);
  assert.ok(toggle, "the panel offers full screen");
  assert.equal(toggle.props["aria-pressed"], false, "a column is not pressed");
  assert.equal(String(toggle.props.children), t.fullscreen);
  assert.equal(toggle.props.title, t.fullscreen, "the title repeats the action");
  const buttons = actions.findAllByType("button");
  assert.equal(buttons.length, 2, "the toggle and the close button share the wrapper");
  assert.ok(buttons.some((button) => hasClass(button, "idea-task-fullscreen")));
  assert.ok(buttons.some((button) => button.props["aria-label"] === TEXT.settings.close));
  panel.unmount();
});

test("full screen is offered even when the panel cannot be closed", async () => {
  // Every other test in this file mounts the panel without onClose; the toggle
  // must not be a passenger of it.
  const panel = await renderPanel(fakeClient());
  const actions = headerActions(panel);
  assert.ok(actions, "the actions wrapper is there without a close button");
  const buttons = actions.findAllByType("button");
  assert.equal(buttons.length, 1, "the wrapper holds the toggle and nothing else");
  assert.ok(hasClass(buttons[0]!, "idea-task-fullscreen"));
  assert.ok(fullscreenToggle(panel), "the toggle is on screen");
  panel.unmount();
});

test("the toggle fills the window and comes back, changing its own label", async () => {
  const doc = fakeDocument();
  try {
    const panel = await renderPanel(fakeClient());
    assert.equal(rootSection(panel).props.className, "idea-panel");

    await act(async () => { fullscreenToggle(panel).props.onClick(); });
    assert.equal(rootSection(panel).props.className, "idea-panel is-fullscreen", "the root carries the mode");
    const open = fullscreenToggle(panel);
    assert.equal(open.props["aria-pressed"], true);
    assert.equal(String(open.props.children), t.exitFullscreen);
    assert.equal(open.props.title, t.exitFullscreen, "the way back is named, not only drawn");

    await act(async () => { fullscreenToggle(panel).props.onClick(); });
    assert.equal(rootSection(panel).props.className, "idea-panel", "the second press returns to the column");
    const closed = fullscreenToggle(panel);
    assert.equal(closed.props["aria-pressed"], false);
    assert.equal(String(closed.props.children), t.fullscreen);
    panel.unmount();
  } finally {
    doc.restore();
  }
});

test("Escape leaves full screen, and a column never takes the key", async () => {
  const doc = fakeDocument();
  try {
    const panel = await renderPanel(fakeClient());
    assert.equal(doc.listeners.size, 0, "a column registers no Escape listener");
    const idle = doc.press("Escape");
    assert.equal(idle.defaultPrevented, false, "an Escape beside the column is left to the shell");
    assert.equal(rootSection(panel).props.className, "idea-panel");

    await act(async () => { fullscreenToggle(panel).props.onClick(); });
    assert.equal(doc.listeners.size, 1, "full screen takes the key while it is open");
    let claimed!: KeydownLike;
    await act(async () => { claimed = doc.press("Escape"); });
    assert.equal(claimed.defaultPrevented, true, "the sheet claims the Escape it acts on");
    assert.equal(rootSection(panel).props.className, "idea-panel", "Escape is the second way back");
    assert.equal(doc.listeners.size, 0, "leaving full screen gives the key back");
    panel.unmount();
  } finally {
    doc.restore();
  }
});

test("a service that fails while full screen keeps the notice, 重试 and the way back", async () => {
  // The stream is held open until the panel is already full screen, so the
  // failure lands in that mode. A 503 is a prerequisite the reader can retry,
  // not a reason to leave them on a full-window surface with no controls.
  let failStream!: (reason: unknown) => void;
  const stream = new Promise<Response>((_resolve, reject) => { failStream = reject; });
  const api = {
    request: async () => view("running"),
    fetchStream: async () => stream,
  } as unknown as ApiClient;
  const doc = fakeDocument();
  try {
    const panel = await renderPanel(api);
    await act(async () => { fullscreenToggle(panel).props.onClick(); });
    assert.equal(rootSection(panel).props.className, "idea-panel is-fullscreen");

    await act(async () => {
      failStream(new ApiRequestError("Evolve is not initialized or unavailable", 503));
      await flush();
    });

    assert.equal(panel.root.findAll((node) => node.type === "section" && node.props["aria-label"] === t.heading).length, 1, "the notice stays on the panel's own section");
    assert.equal(rootSection(panel).props.className, "idea-panel is-fullscreen", "the mode is the panel's, not the view's");
    assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
    assert.ok(buttonWith(panel, t.retry), "重试 is still reachable in full screen");
    const toggle = fullscreenToggle(panel);
    assert.ok(toggle, "the way back is still on screen");
    assert.equal(toggle.props["aria-pressed"], true);
    assert.equal(String(toggle.props.children), t.exitFullscreen);

    await act(async () => { doc.press("Escape"); });
    assert.equal(rootSection(panel).props.className, "idea-panel", "Escape still leaves the mode");
    panel.unmount();
  } finally {
    doc.restore();
  }
});

test("leaving full screen keeps the tree, the selected node and the view it showed", async () => {
  const selected: IdeaTreeNode = {
    activeExecutionId: null,
    artifactRefs: [],
    attemptCount: 0,
    childrenIds: [],
    completedResultHandle: null,
    createdAt: "2026-11-18T00:00:00Z",
    depth: 0,
    hypothesis: "缓释膜的孔径分布决定通量",
    id: "node-1",
    insight: null,
    lastExecutionId: null,
    parentId: null,
    priority: 0,
    pruneReason: null,
    result: null,
    score: null,
    searchStatus: "active",
    status: "pending",
    updatedAt: "2026-11-18T00:00:00Z",
  };
  const base = view();
  const withNode = { ...base, graph: { ...base.graph, nodes: [selected] } };
  const api = {
    reads: 0,
    request: async () => { api.reads += 1; return withNode; },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient & { reads: number };

  const doc = fakeDocument();
  try {
    const panel = await renderPanel(api);
    const nodeButton = panel.root.findAll((node) => node.type === "button" && String(node.props.className).includes("idea-tree-node-button"))[0]!;
    await act(async () => { nodeButton.props.onClick(); });
    assert.equal(panel.root.findAll((node) => node.type === "section" && node.props["aria-label"] === t.detail.title).length, 1, "the node was selected");
    const readsBefore = api.reads;

    await act(async () => { fullscreenToggle(panel).props.onClick(); });
    await act(async () => { fullscreenToggle(panel).props.onClick(); });

    const detail = panel.root.findAll((node) => node.type === "section" && node.props["aria-label"] === t.detail.title)[0];
    assert.ok(detail, "the selected node's detail survived the round trip");
    const hypothesis = detail.findAll((node) => node.type === "p" && node.props.className === "idea-node-hypothesis")[0];
    assert.equal(String(hypothesis?.props.children), "缓释膜的孔径分布决定通量");
    assert.equal(panel.root.findAll((node) => node.type === "button" && node.props["aria-pressed"] === true && String(node.props.className).includes("idea-tree-node-button")).length, 1, "the node is still selected");
    assert.equal(api.reads, readsBefore, "the panel was not rebuilt: nothing was read again");
    panel.unmount();
  } finally {
    doc.restore();
  }
});

test("a 503 is a prerequisite, not an empty tree", async () => {
  const api = fakeClient({ unavailable: true });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
  panel.unmount();
});

test("pause sends one control call and shows the returned state", async () => {
  const api = fakeClient();
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const button = panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.pause))[0]!;
  await act(async () => { button.props.onClick(); });
  await act(async () => { await flush(); });
  const control = api.calls.filter((call) => call.method === "POST" && (call.body as { operation?: string }).operation === "pause");
  assert.equal(control.length, 1);
  assert.match(JSON.stringify(panel.toJSON()), /已暂停/);
  panel.unmount();
});

test("继续 reports the resumed view, so the card at the transcript's foot can follow it", async () => {
  const api = recordingClient({ readView: () => view("interrupted") });
  const seen: IdeaResearchView[] = [];
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(React.createElement(IdeaResearchPanel, {
      client: api,
      onResearchChanged: (next: IdeaResearchView) => { seen.push(next); },
      researchId: "research-1",
      sessionId: "s1",
    }));
  });
  await act(async () => { await flush(); });
  assert.equal(seen.at(-1)?.research.status, "interrupted", "the panel's own read is reported as well");

  await act(async () => { buttonWith(panel, t.resume).props.onClick(); });
  await act(async () => { await flush(); });

  assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1, "继续 is one control call");
  assert.equal(seen.at(-1)?.research.status, "running", "the state the engine returned after 继续 is handed back");
  panel.unmount();
});

test("继续 followed by closing the panel still reports the answer", async () => {
  let releaseContinue!: () => void;
  const held = new Promise<void>((resolve) => { releaseContinue = resolve; });
  const api = {
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) as { operation?: string } : {};
      if (body.operation === "continue") {
        await held;
        return view("running");
      }
      return view("interrupted");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient;
  const seen: Array<{ status: string; sessionId: string }> = [];
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(React.createElement(IdeaResearchPanel, {
      client: api,
      onResearchChanged: (next: IdeaResearchView, fromSession: string) => { seen.push({ status: next.research.status, sessionId: fromSession }); },
      researchId: "research-1",
      sessionId: "s1",
    }));
  });
  await act(async () => { await flush(); });
  const before = seen.length;

  await act(async () => { buttonWith(panel, t.resume).props.onClick(); });
  // The reader presses 继续 and then closes the panel while the request is in
  // flight: the shortest path to the reported bug, and the answer must still land
  // in the session list.
  await act(async () => { panel.unmount(); });
  await act(async () => { releaseContinue(); await flush(); });

  assert.ok(seen.length > before, "the answer is reported after the panel is gone");
  assert.equal(seen.at(-1)?.status, "running");
  assert.equal(seen.at(-1)?.sessionId, "s1", "it says which session it belongs to");
});

test("a live stream frame replaces the view without refetching", async () => {
  const stopped = {
    ...view("completed"),
    research: { ...view("running").research, status: "completed", usageKnown: true, tokens: 900 },
    // The first frame of a stream is the whole tree; later frames are deltas.
    graph: { ...view("completed").graph, full: true, removed: [] },
  };
  const api = fakeClient({ streamBody: `data: ${JSON.stringify(stopped)}\n\n` });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const before = api.calls.length;
  assert.match(JSON.stringify(panel.toJSON()), /已完成/);
  assert.equal(api.calls.length, before, "the frame is the update; nothing is fetched again");
  panel.unmount();
});

test("结束 asks before it ends a research that cannot be resumed", async () => {
  const api = fakeClient();
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const end = panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.end))[0]!;
  await act(async () => { end.props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(
    api.calls.filter((call) => (call.body as { operation?: string } | undefined)?.operation === "end").length,
    0,
    "the first press only asks",
  );
  assert.match(JSON.stringify(panel.toJSON()), /结束后不可恢复/);
  const confirm = panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.end) && node !== end)[0]!;
  await act(async () => { confirm.props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(
    api.calls.filter((call) => (call.body as { operation?: string } | undefined)?.operation === "end").length,
    1,
    "the second press is the one that ends it",
  );
  panel.unmount();
});

test("a budget-exhausted research is finished, not resumable, and names the tokens it spent", async () => {
  const api = fakeClient({
    status: "budget_exhausted",
    researchPatch: {
      tokens: 200000, usageKnown: true,
      reason: "Remaining token budget cannot fund the next stage. Used 200000 of 200000 tokens",
      settings: { maxRounds: 3, candidatesPerRound: 2, maxSearchRounds: 2, maxNodes: 20, maxDepth: 3, maxActiveDirections: 2, pruneThreshold: 0.2, maxTokens: 200000 },
    },
  });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(panel.toJSON());
  assert.match(text, /已结束/, "a spent budget is a finished research, not 已暂停");
  assert.equal(text.includes("已暂停"), false);
  assert.equal(panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.resume)).length, 0, "there is no 继续 button to press into the same ceiling");
  assert.match(text, /200000/, "the note names the used and limit token counts");
  assert.equal(text.includes("Remaining token budget cannot fund the next stage"), false, "the engine's English reason is not shown verbatim");
  assert.equal(api.calls.filter((call) => (call.body as { operation?: string } | undefined)?.operation === "continue").length, 0);
  panel.unmount();
});

test("a user pause still offers 继续", async () => {
  const api = fakeClient({ status: "paused" });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(panel.toJSON());
  assert.match(text, /已暂停/);
  assert.ok(panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.resume)).length > 0, "a paused research is still resumable");
  panel.unmount();
});

test("a dropped stream refetches and reconnects instead of keeping a stale frame", async () => {
  let attempts = 0;
  const calls: string[] = [];
  const api = {
    calls,
    request: async (path: string, init?: { method?: string; body?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      return view("running");
    },
    fetchStream: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("stream dropped");
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const before = calls.length;
  // The first reconnect waits a second; waiting for it keeps this test
  // independent of fake-timer support in the renderer.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_600)); });
  assert.ok(calls.length > before, "the panel re-read the research before reconnecting");
  assert.ok(attempts >= 2, "the stream was retried");
  panel.unmount();
});

test("a stream that keeps failing leaves 重试 rather than a dead error", async () => {
  const calls: string[] = [];
  const api = {
    request: async (path: string) => { calls.push(path); return view("running"); },
    fetchStream: async () => { throw new Error("stream dropped"); },
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /stream dropped/);
  const retry = panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.retry))[0]!;
  assert.ok(retry, "the error is not the last word");
  const before = calls.length;
  await act(async () => { retry.props.onClick(); });
  await act(async () => { await flush(); });
  assert.ok(calls.length > before, "重试 reads the research again");
  panel.unmount();
});

test("a 503 clears once a later read works", async () => {
  let fail = true;
  const api = {
    request: async () => {
      if (fail) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      return view("running");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
  fail = false;
  const retry = panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.retry))[0]!;
  await act(async () => { retry.props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(JSON.stringify(panel.toJSON()).includes("尚未就绪"), false, "the notice goes away when the service answers");
  panel.unmount();
});

type RecordedCall = { operation?: string };

function recordingClient(behaviour: {
  control?: (operation: string, attempt: number) => Error | undefined;
  read?: (attempt: number) => Error | undefined;
  readView?: (attempt: number) => unknown;
} = {}) {
  const calls: RecordedCall[] = [];
  let reads = 0;
  let controls = 0;
  const api = {
    calls,
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) as { operation?: string } : {};
      calls.push({ operation: body.operation });
      if (body.operation === "pause" || body.operation === "continue" || body.operation === "end") {
        controls += 1;
        const failure = behaviour.control?.(body.operation!, controls);
        if (failure) throw failure;
        return view(body.operation === "pause" ? "paused" : "running");
      }
      reads += 1;
      const failure = behaviour.read?.(reads);
      if (failure) throw failure;
      return behaviour.readView?.(reads) ?? view("running");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient & { calls: RecordedCall[] };
  return api;
}

async function renderPanel(api: ApiClient): Promise<ReactTestRenderer> {
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  return panel;
}

function buttonWith(panel: ReactTestRenderer, label: string) {
  return panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(label))[0]!;
}

test("a refused control keeps its reason on the error bar after a successful reload", async () => {
  const refusal = "the engine refused to pause";
  const api = recordingClient({
    control: () => new ApiRequestError(refusal, 409),
    readView: (attempt) => (attempt >= 2 ? { ...view("paused"), research: { ...view("paused").research, objective: "刷新后的目标" } } : undefined),
  });
  const panel = await renderPanel(api);
  await act(async () => { buttonWith(panel, t.pause).props.onClick(); });
  await act(async () => { await flush(); });

  const text = JSON.stringify(panel.toJSON());
  assert.match(text, new RegExp(refusal), "the refusal outlives the reload");
  assert.ok(
    api.calls.filter((call) => call.operation === "get").length >= 2,
    "the panel re-read the research after the refusal instead of keeping the optimistic view",
  );
  assert.match(text, /刷新后的目标/, "the reload's view replaced the old one");
  assert.ok(buttonWith(panel, t.retry), "重试 is still offered with the refusal");
  panel.unmount();
});

test("a reload failure does not replace the control refusal with the read error", async () => {
  let failRead = false;
  const api = recordingClient({
    control: () => new ApiRequestError("the engine refused to pause", 409),
    read: () => (failRead ? new Error("the reload read failed") : undefined),
  });
  const panel = await renderPanel(api);
  failRead = true;
  await act(async () => { buttonWith(panel, t.pause).props.onClick(); });
  await act(async () => { await flush(); });

  const text = JSON.stringify(panel.toJSON());
  assert.match(text, /the engine refused to pause/, "the real reason stays visible");
  assert.equal(text.includes("the reload read failed"), false, "the read error does not mask the refusal");
  panel.unmount();
});

test("a control that succeeds clears an earlier refusal", async () => {
  const api = recordingClient({
    control: (_operation, attempt) => (attempt === 1 ? new ApiRequestError("the engine refused to pause", 409) : undefined),
  });
  const panel = await renderPanel(api);
  await act(async () => { buttonWith(panel, t.pause).props.onClick(); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /the engine refused to pause/);

  await act(async () => { buttonWith(panel, t.pause).props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(JSON.stringify(panel.toJSON()).includes("the engine refused to pause"), false);
  assert.match(JSON.stringify(panel.toJSON()), /已暂停/);
  panel.unmount();
});

test("重试 after a refused control clears the error bar on a successful read", async () => {
  const api = recordingClient({ control: () => new ApiRequestError("the engine refused to pause", 409) });
  const panel = await renderPanel(api);
  await act(async () => { buttonWith(panel, t.pause).props.onClick(); });
  await act(async () => { await flush(); });
  const before = api.calls.filter((call) => call.operation === "get").length;

  await act(async () => { buttonWith(panel, t.retry).props.onClick(); });
  await act(async () => { await flush(); });

  assert.equal(JSON.stringify(panel.toJSON()).includes("the engine refused to pause"), false);
  assert.ok(api.calls.filter((call) => call.operation === "get").length > before, "重试 reads the research again");
  panel.unmount();
});

test("the panel explains a queued stop with its bound and the round", async () => {
  // #1625: a queued end behind a pause used to leave the panel on "Pausing" with
  // no statement of what it is waiting for or for how long.
  const api = fakeClient({ status: "pausing", researchPatch: { pendingStop: "end", stopPollMs: 250 } });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes(t.ending), "the queued end is named");
  assert.ok(text.includes(t.pending.end(250, 1, 3)), "the bound and the round are stated");
  assert.equal(text.includes(t.pending.pause(250, 1, 3)), false, "the queued end is not reported as a pause");
  panel.unmount();
});

/** One selector's declarations, top-level rules only (at-rule bodies skipped). */
function ruleBody(selector: string): string {
  const sheet = readFileSync(new URL("../src/styles/idea-tree.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const bodies: string[] = [];
  for (const match of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(",").map((part) => part.trim()).includes(selector)) bodies.push(match[2]);
  }
  return bodies.join("\n");
}

test("a long objective scrolls the panel instead of collapsing the drawing", () => {
  // The panel is a column of the shell. It used to refuse to scroll while its
  // flex body was allowed to shrink to nothing, so a long objective pushed the
  // drawing and the actions out of reach.
  const panel = ruleBody(".idea-panel");
  assert.match(panel, /display:\s*flex/u, "the panel is still a column");
  assert.match(panel, /flex-direction:\s*column/u, "the panel is still a column");
  assert.match(panel, /overflow-y:\s*(auto|scroll)/u, "the panel scrolls as a whole");
  assert.doesNotMatch(panel, /overflow:\s*hidden/u, "a hidden panel is what lost the drawing");

  const body = ruleBody(".idea-panel-body");
  const floor = /min-height:\s*([0-9.]+)px/u.exec(body);
  assert.ok(floor, "the drawing's column declares a floor");
  assert.ok(Number(floor![1]) >= 200, `the floor is at least 200px, saw ${floor![1]}px`);
});
