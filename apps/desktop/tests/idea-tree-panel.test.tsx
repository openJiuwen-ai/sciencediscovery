// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type { IdeaResearchView, IdeaTreeNode } from "@sciencediscovery/schema";
import { IdeaResearchPanel } from "../src/views/idea/IdeaResearchPanel.js";
import { IdeaTreeView } from "../src/views/idea/IdeaTree.js";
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

function openOverviewTab(panel: ReactTestRenderer) {
  const tab = panel.root.findAll((node) => node.type === "button" && node.props.role === "tab" && renderedText(node).includes(t.tabs.overview))[0]!;
  return act(async () => { tab.props.onClick(); });
}

test("the overview tab shows the whole objective the transcript card shortened, without repeating it on the tree tab", async () => {
  const objective = "评估不同预处理工艺对水处理膜通量衰减的影响并给出最优参数组合与运行条件";
  const api = fakeClient({ objective });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  // On the default tree tab, the objective paragraph is not duplicated above the tree.
  assert.equal(objectiveParagraphs(panel).length, 0, "no duplicate objective strip on the tree tab");
  // Switching to 任务概述 shows the full objective paragraph.
  await openOverviewTab(panel);
  const blocks = objectiveParagraphs(panel);
  assert.equal(blocks.length, 1, "one description block on the overview tab");
  assert.equal(String(blocks[0]!.props.children), objective);
  panel.unmount();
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

test("a spent round budget hides 继续 and keeps the ideate failure localized", async () => {
  const failure = "ideate: invalid model result after one correction: empty or truncated model output; stage cannot continue";
  for (const status of ["paused", "interrupted"]) {
    const api = fakeClient({ status, researchPatch: { round: 3, reason: failure } });
    const panel = await renderPanel(api);
    assert.equal(
      panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.resume)).length,
      0,
      `${status} at round 3/3 has no action the engine would refuse`,
    );
    const summaries = panel.root.findAll((node) => node.type === "p" && node.props.className === "idea-panel-reason");
    assert.equal(summaries.length, 2, `${status} shows both the budget and the stage explanation`);
    assert.ok(JSON.stringify(summaries[0]!.children).includes(t.roundBudgetSpent(3, 3)), `${status} explains the spent round budget`);
    assert.match(JSON.stringify(summaries[1]!.children), /构想阶段没有产出可用假设/, `${status} localizes the preserved ideate reason`);
    const details = panel.root.findAll((node) => node.type === "p" && node.props.className === "idea-panel-reason-detail");
    assert.equal(details.length, 1, `${status} keeps the engine sentence as secondary detail`);
    assert.equal(JSON.stringify(details[0]!.children), JSON.stringify([failure]));
    panel.unmount();
  }
});

test("a known reason other than the engine refusal stays localized at the boundary", async () => {
  const api = fakeClient({ status: "paused", researchPatch: { round: 3, reason: "Paused by user" } });
  const panel = await renderPanel(api);
  const summaries = panel.root.findAll((node) => node.type === "p" && node.props.className === "idea-panel-reason");
  assert.equal(
    panel.root.findAll((node) => node.type === "button" && JSON.stringify(node.props.children).includes(t.resume)).length,
    0,
    "the spent boundary still hides 继续",
  );
  assert.ok(JSON.stringify(summaries[0]!.children).includes(t.roundBudgetSpent(3, 3)), "the budget is explained");
  assert.match(JSON.stringify(summaries[1]!.children), /用户已暂停/, "the preserved pause reason is localized, not dropped");
  panel.unmount();
});

test("a spent boundary does not print an unrecognized engine reason", async () => {
  const refusal = "Research has spent its round budget (3 of 3 rounds) with no pending batch; start a new research";
  const api = fakeClient({ status: "interrupted", researchPatch: { round: 3, reason: refusal } });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes(t.roundBudgetSpent(3, 3)), "the boundary still explains the budget");
  assert.equal(text.includes(refusal), false, "the engine's English refusal is not echoed at the boundary");
  panel.unmount();
});

test("a spent-round refusal from the API is localized on the error bar", async () => {
  const refusal = "Research has spent its round budget (3 of 3 rounds) with no pending batch; start a new research";
  const api = recordingClient({
    control: () => new ApiRequestError(refusal, 409, "IDEA_RESEARCH_ROUND_BUDGET_SPENT", { maxRounds: 3, round: 3 }),
    readView: () => view("interrupted", "提升膜通量", { round: 2, reason: null }),
  });
  const panel = await renderPanel(api);
  await act(async () => { buttonWith(panel, t.resume).props.onClick(); });
  await act(async () => { await flush(); });

  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes(t.roundBudgetSpent(3, 3)), "the backstop refusal uses the same localized copy");
  assert.equal(text.includes(refusal), false, "the raw English refusal is not shown");
  panel.unmount();
});

test("a research with rounds left or a pending batch still offers 继续", async () => {
  for (const patch of [{ round: 2, batch: [] }, { round: 3, batch: ["node-1"] }] as const) {
    const api = fakeClient({ status: "interrupted", researchPatch: { ...patch } });
    const panel = await renderPanel(api);
    assert.ok(buttonWith(panel, t.resume), `${patch.round} rounds and ${patch.batch.length} pending still has work to resume`);
    panel.unmount();
  }
});

test("an ideate failure is summarized in Chinese and keeps the engine sentence as detail", async () => {
  const failure = "ideate: invalid model result after one correction: empty or truncated model output; stage cannot continue";
  const api = fakeClient({ status: "interrupted", researchPatch: { round: 2, reason: failure } });
  const panel = await renderPanel(api);
  const summaries = panel.root.findAll((node) => node.type === "p" && node.props.className === "idea-panel-reason");
  assert.equal(summaries.length, 1);
  const summary = JSON.stringify(summaries[0]!.children);
  assert.match(summary, /构想阶段没有产出可用假设/, "the interrupted card leads with localized copy");
  assert.equal(summary.includes(failure), false, "the raw English sentence is not the primary explanation");
  const details = panel.root.findAll((node) => node.type === "p" && node.props.className === "idea-panel-reason-detail");
  assert.equal(details.length, 1, "the engine's sentence stays available as secondary detail");
  assert.equal(JSON.stringify(details[0]!.children), JSON.stringify([failure]));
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

function objectiveParagraphs(panel: ReactTestRenderer): Array<{ props: Record<string, unknown> }> {
  return panel.root.findAll((node) =>
    typeof node.type === "string"
    && String(node.props?.className ?? "").split(" ").includes("idea-panel-objective")) as never;
}

test("the objective reads as body text and keeps the lines its author wrote", async () => {
  const objective = [
    "目标：提升薄膜通量并保持选择性",
    "约束：入口压力 ≤ 3 bar，清洗周期 ≥ 7 天",
    "1. 给出三组候选方向并说明取舍",
    "超长标记：" + "unbreakabletoken".repeat(8),
  ].join("\n");
  const api = fakeClient({ objective });
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  await openOverviewTab(panel);

  const blocks = objectiveParagraphs(panel);
  assert.equal(blocks.length, 1, "the description is drawn as a paragraph, not a heading");
  assert.equal(String(blocks[0]!.props.children), objective, "every line break survives");
  assert.equal(panel.root.findAll((node) => node.type === "h2" && String(node.props.children) === objective).length, 0,
    "and it is not the bold heading block");
  panel.unmount();
});

/** `react-test-renderer` has no layout, so the paragraph is given the two
 *  numbers a browser would report. It also gets the one method the component
 *  calls on a host node, so the collapse hand-off can be asserted instead of
 *  throwing on a layout-only stand-in (#1657 review, F7). */
function withBox(
  scrollHeight: number,
  clientHeight: number,
  expanded: { scrollHeight: number; clientHeight: number } = { scrollHeight: clientHeight, clientHeight },
) {
  const focused: string[] = [];
  return {
    focused,
    createNodeMock: (element: { type?: unknown; props?: Record<string, unknown> }) => {
      if (element.type === "p") {
        // Expanded, the block scrolls inside its ceiling; by default a text that
        // fits there, which is the case where collapsing removes the control.
        const open = String(element.props?.["className"] ?? "").split(" ").includes("is-expanded");
        const box = open ? expanded : { scrollHeight, clientHeight };
        return { ...box, focus: () => focused.push("paragraph") };
      }
      if (element.type === "button") return { focus: () => focused.push("button") };
      return null;
    },
  };
}

async function mountPanel(objective: string, box: { createNodeMock: (element: { type?: unknown }) => unknown }) {
  const api = fakeClient({ objective });
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(
      React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" }),
      box as never,
    );
  });
  await act(async () => { await flush(); });
  await openOverviewTab(panel);
  return panel;
}

function toggleOf(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "button" && node.props["aria-expanded"] !== undefined)[0];
}

test("a clamped objective gets the control, and it shows the rest", async () => {
  // Four authored lines of ~60 CJK characters: neither "more than six lines" nor
  // "longer than 280 characters" would have caught this one, yet at the default
  // panel width it wraps past the six-line clamp.
  const objective = Array.from({ length: 4 }, () => "评估不同预处理工艺对膜通量衰减的影响并给出参数组合与运行条件，同时说明取舍理由").join("\n");
  const box = withBox(300, 143);
  const panel = await mountPanel(objective, box);

  const toggle = toggleOf(panel)!;
  assert.ok(toggle, "clipped text gets a way to the rest");
  assert.equal(toggle.props["aria-expanded"], false, "it starts clamped");
  assert.equal(objectiveParagraphs(panel)[0]!.props["tabIndex"], -1, "the collapsed text is not a tab stop");
  await act(async () => { toggle.props.onClick(); });
  const toggled = toggleOf(panel)!;
  assert.equal(toggled.props["aria-expanded"], true, "the control opens the full text");
  assert.equal(String(objectiveParagraphs(panel)[0]!.props.children), objective, "the full text is always in the document");
  assert.equal(objectiveParagraphs(panel)[0]!.props["tabIndex"], 0, "expanded, the block's own scroller is reachable by Tab");

  await act(async () => { toggled.props.onClick(); });
  const collapsed = toggleOf(panel)!;
  assert.ok(collapsed, "the control stays mounted: collapsing no longer flashes it out and back");
  assert.equal(collapsed.props["aria-expanded"], false, "and closes it again");
  assert.equal(objectiveParagraphs(panel)[0]!.props["tabIndex"], -1, "collapsed, the block is not a tab stop");
  assert.deepEqual(box.focused, ["button"], "collapsing keeps the keyboard on the control it was pressed from");
  panel.unmount();
});

test("a resize between expanding and collapsing hands the keyboard to the paragraph", async () => {
  // F9: the collapse commit focuses the control, then its own measurement can
  // find that a resize made the text fit and remove the control again. The
  // keyboard must move to the paragraph instead of falling to the page.
  const objective = Array.from({ length: 4 }, () => "评估不同预处理工艺对膜通量衰减的影响并给出参数组合与运行条件，同时说明取舍理由").join("\n");
  const collapsed = { scrollHeight: 300, clientHeight: 143 };
  const focused: string[] = [];
  const paragraphBox = () => {
    // The renderer builds one host node per element and reuses it, so the box
    // reads the live numbers: changing `collapsed` must be visible to the next
    // measurement, the way a real resize is.
    const node: { focus: () => void } = { focus: () => focused.push("paragraph") };
    Object.defineProperty(node, "scrollHeight", { get: () => collapsed.scrollHeight });
    Object.defineProperty(node, "clientHeight", { get: () => collapsed.clientHeight });
    return node;
  };
  const box = {
    createNodeMock: (element: { type?: unknown; props?: Record<string, unknown> }) => {
      if (element.type === "p") {
        const open = String(element.props?.["className"] ?? "").split(" ").includes("is-expanded");
        return open ? { scrollHeight: 143, clientHeight: 143, focus: () => focused.push("paragraph") } : paragraphBox();
      }
      if (element.type === "button") return { focus: () => focused.push("button") };
      return null;
    },
  };
  const panel = await mountPanel(objective, box);
  assert.ok(toggleOf(panel), "the tall text starts clamped");

  await act(async () => { toggleOf(panel)!.props.onClick(); });
  assert.equal(toggleOf(panel)!.props["aria-expanded"], true, "the control opened the text");
  focused.length = 0;

  // The reader widens the panel between the two clicks: the text now fits in the
  // six lines, so the collapse render's own measurement removes the control.
  collapsed.clientHeight = 300;
  await act(async () => { toggleOf(panel)!.props.onClick(); });

  assert.equal(toggleOf(panel), undefined, "the control is gone: nothing is hidden any more");
  assert.deepEqual(focused, ["button", "paragraph"], "the keyboard went from the removed control to the paragraph");
  panel.unmount();
});

test("text that fits the clamp gets no control, however many lines were authored", async () => {
  // Nine authored lines, but the box says nothing is hidden: the control follows
  // the rendered box, not the text.
  const objective = Array.from({ length: 9 }, (_, index) => `第 ${index + 1} 行`).join("\n");
  const panel = await mountPanel(objective, withBox(143, 143));
  assert.equal(toggleOf(panel), undefined, "nothing is clipped, so there is nothing to expand");
  panel.unmount();
});

test("the description's stylesheet contract is body text that wraps and clamps", () => {
  const css = readFileSync(new URL("../src/styles/idea-tree.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const bodies: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(",").map((part) => part.trim()).includes(".idea-panel-objective")) bodies.push(match[2]);
  }
  const block = bodies.join("\n");
  assert.match(block, /font-weight:\s*(400|500)/u, "not the heading's default bold");
  assert.match(block, /white-space:\s*pre-wrap/u, "the author's line breaks are kept");
  assert.match(block, /overflow-wrap:\s*anywhere/u, "an unbroken token wraps inside the column");
  assert.match(block, /-webkit-line-clamp:\s*6/u, "six lines before the control");
});

test("an expanded description is bounded, so the header cannot hide the way back", () => {
  // #1657 review: the clamp was lifted on expand with nothing bounding the
  // header; the panel scrolls, but an unbounded header still pushes the drawing
  // and the close control off the screen.
  const css = readFileSync(new URL("../src/styles/idea-tree.css", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const expanded: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].split(",").map((part) => part.trim()).includes(".idea-panel-objective.is-expanded")) expanded.push(match[2]);
  }
  const block = expanded.join("\n");
  assert.match(block, /max-height:/u, "the expanded block has a ceiling");
  assert.match(block, /overflow-y:\s*auto/u, "and scrolls inside itself past it");
});

/* ── the full-screen mode (#1645) ─────────────────────────────────────────── */
test("the panel goes full screen and comes back, staying mounted", async () => {
  const api = fakeClient();
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });

  const section = () => panel.root.findAll((node) => typeof node.type === "string" && String(node.props?.className ?? "").startsWith("idea-panel"))[0]!;
  const control = () => panel.root.findAll((node) => node.type === "button" && node.props["aria-pressed"] !== undefined)[0]!;
  const treeFitMode = () => {
    const tree = panel.root.findAll((node) => node.type === IdeaTreeView)[0]!;
    return tree.props.fitMode;
  };

  assert.equal(control().props["aria-pressed"], false, "it starts in the column");
  assert.equal(String(section().props.className).includes("is-fullscreen"), false);
  assert.equal(treeFitMode(), "width", "the column fits by width only");

  await act(async () => { control().props.onClick(); });
  assert.equal(control().props["aria-pressed"], true, "the control reports the mode");
  assert.match(String(section().props.className), /is-fullscreen/u, "and the column takes the mode");
  assert.equal(treeFitMode(), "contain", "full screen also fits to the height");

  await act(async () => { control().props.onClick(); });
  assert.equal(control().props["aria-pressed"], false, "and it steps back out");
  assert.equal(String(section().props.className).includes("is-fullscreen"), false);
  assert.equal(treeFitMode(), "width", "leaving full screen returns to width-only fitting");
  panel.unmount();
});

test("Escape leaves full screen, and the mode binds nothing while it is off", async () => {
  // react-test-renderer has no DOM, so the key path gets a stub document: the
  // panel registers one keydown listener only while the mode is on (#1645 F5).
  const listeners = new Set<(event: { defaultPrevented: boolean; key: string; preventDefault: () => void }) => void>();
  const stub = {
    addEventListener: (_type: string, fn: (event: never) => void) => { listeners.add(fn as never); },
    removeEventListener: (_type: string, fn: (event: never) => void) => { listeners.delete(fn as never); },
  };
  const globals = globalThis as { document?: unknown };
  globals.document = stub;
  try {
    const api = fakeClient();
    let panel!: ReactTestRenderer;
    await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
    await act(async () => { await flush(); });
    const control = () => panel.root.findAll((node) => node.type === "button" && node.props["aria-pressed"] !== undefined)[0]!;

    assert.equal(listeners.size, 0, "a column claims no key");

    await act(async () => { control().props.onClick(); });
    assert.equal(listeners.size, 1, "full screen binds exactly one listener");

    const event = {
      defaultPrevented: false,
      key: "Escape",
      preventDefault() { this.defaultPrevented = true; },
    };
    await act(async () => { for (const fn of [...listeners]) fn(event); });
    assert.equal(event.defaultPrevented, true, "the mode claims Escape");
    assert.equal(control().props["aria-pressed"], false, "Escape steps back out");

    assert.equal(listeners.size, 0, "the binding goes with the mode");
    panel.unmount();
  } finally {
    delete globals.document;
  }
});

test("a sidecar failure while full screen drops the mode instead of stranding the reader in it", async () => {
  // #1645 F4: the unavailable branch draws no header, so a 503 that arrived
  // while the mode was on used to leave state and render disagreeing — Escape
  // still claimed, and a later successful read re-entering full screen unasked.
  const options: { unavailable?: boolean } = {};
  const api = fakeClient(options as never);
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });

  const section = () => panel.root.findAll((node) => typeof node.type === "string" && String(node.props?.className ?? "").startsWith("idea-panel"))[0]!;
  const toggle = () => panel.root.findAll((node) => node.type === "button" && node.props["aria-pressed"] !== undefined)[0]!;
  await act(async () => { toggle().props.onClick(); });
  assert.match(String(section().props.className), /is-fullscreen/u, "the mode is on");

  options.unavailable = true;
  const pause = panel.root.findAll((node) => node.type === "button" && String(node.props?.children ?? "") === TEXT.ideaTree.pause)[0]!;
  await act(async () => { await pause.props.onClick(); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/, "the 503 takes the sheet away");
  assert.equal(String(section().props.className).includes("is-fullscreen"), false, "and the mode goes with it");

  options.unavailable = false;
  const retry = panel.root.findAll((node) => node.type === "button" && String(node.props?.children ?? "") === TEXT.ideaTree.retry)[0]!;
  await act(async () => { await retry.props.onClick(); });
  await act(async () => { await flush(); });
  assert.equal(String(section().props.className).includes("is-fullscreen"), false, "a recovering sidecar must not drop the reader back in");
  panel.unmount();
});

test("the full-screen sheet lets the drawing take the height the column gained", () => {
  // #1645 F1: lifting the column to `inset: 0` only widened the sheet while the
  // drawing kept `.idea-tree`'s inline cap, so the lower half stayed empty.
  const shell = ruleBody(".idea-panel.is-fullscreen .idea-tree-shell");
  assert.match(shell, /flex:\s*1\s+1\s+auto/u, "the drawing's row takes the leftover height");
  assert.match(shell, /min-height:\s*120px/u, "and it keeps the drawing's floor instead of shrinking to nothing");

  const tree = ruleBody(".idea-panel.is-fullscreen .idea-tree");
  assert.match(tree, /max-height:\s*none/u, "the inline cap is gone in full screen");
  assert.match(tree, /min-height:\s*120px/u, "the floor stays");

  // F3: the toggle keeps Evolve's pressed look instead of a bare icon.
  assert.match(ruleBody('.idea-task-fullscreen[aria-pressed="true"]'), /border-color:\s*#1968f0/u);

  // F8: the unpressed label names a token the app actually defines. `--ink-2`
  // is written elsewhere only with a fallback and is declared nowhere, so the
  // colour silently became the panel's body ink instead of Evolve's #4d4d4d.
  assert.match(ruleBody(".idea-task-fullscreen"), /color:\s*var\(--text-secondary\)/u, "the label takes the muted token");
  const tokens = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
  assert.match(tokens, /--text-secondary:\s*#4d4d4d/u, "which is the same colour Evolve's button uses");
});

/** Two nodes so the detail can move between them. */
function treeNode(patch: Partial<IdeaTreeNode> & { id: string }): IdeaTreeNode {
  return {
    activeExecutionId: null, artifactRefs: [], attemptCount: 0, childrenIds: [], completedResultHandle: null,
    createdAt: "2026-11-18T00:00:00Z", depth: 0, hypothesis: "假设", id: patch.id, insight: null,
    lastExecutionId: null, parentId: null, priority: 0, pruneReason: null, result: null, score: null,
    searchStatus: "active", status: "pending", updatedAt: "2026-11-18T00:00:00Z", ...patch,
  };
}

/** The panel's own read, answered with the given tree; a paused research never
 *  opens a stream, so an empty one is never read. */
function treeClient(
  nodes: IdeaTreeNode[],
  researchPatch: Partial<IdeaResearchView["research"]> = {},
): ApiClient {
  const base = view("paused", "提升膜通量", researchPatch);
  return {
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
    request: async () => ({ ...base, graph: { ...base.graph, nodes } }),
  } as unknown as ApiClient;
}

/** A paused research with recorded calls and an optional held control response. */
function nodeClient(
  nodes: IdeaTreeNode[],
  hold?: (operation: string) => Promise<void> | undefined,
): ApiClient & { calls: Array<{ operation?: string }> } {
  const calls: Array<{ operation?: string }> = [];
  const base = view("paused");
  const api = {
    calls,
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
    request: async (_path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) as { operation?: string } : {};
      calls.push({ operation: body.operation });
      if (body.operation === "continue" && hold !== undefined) await hold(body.operation);
      return { ...base, graph: { ...base.graph, nodes } };
    },
  };
  return api as unknown as ApiClient & { calls: typeof calls };
}

/** The rendered text of a test instance, so a node button is found by its idea. */
function renderedText(item: ReactTestInstance): string {
  return item.findAll(() => true)
    .flatMap((child) => child.children.filter((value): value is string => typeof value === "string"))
    .join(" ");
}

async function mountTree(
  nodes: IdeaTreeNode[],
  researchPatch: Partial<IdeaResearchView["research"]> = {},
): Promise<ReactTestRenderer> {
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(React.createElement(IdeaResearchPanel, {
      client: treeClient(nodes, researchPatch),
      researchId: "research-1",
      sessionId: "s1",
    }));
  });
  await act(async () => { await flush(); });
  return panel;
}

function nodeButton(panel: ReactTestRenderer, idea: string): ReactTestInstance {
  return panel.root.findAll((item) => item.type === "button"
    && String(item.props.className ?? "").includes("idea-tree-node-button")
    && (renderedText(item).includes(idea) || item.props.title === idea))[0]!;
}

const detailSections = (panel: ReactTestRenderer): ReactTestInstance[] =>
  panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-node-detail"));

function metricCell(panel: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-metric-cell"))
    .find((cell) => renderedText(cell).includes(label));
}

function metricValue(panel: ReactTestRenderer, label: string): string {
  const cell = metricCell(panel, label);
  assert.ok(cell, `metric ${label} is rendered`);
  const value = cell.findAll((item) => String(item.props.className ?? "").includes("idea-metric-value"))[0]!;
  return value.children
    .map((child) => (typeof child === "string" || typeof child === "number" ? String(child) : renderedText(child as ReactTestInstance)))
    .join("");
}

function panelTab(panel: ReactTestRenderer, label: string): ReactTestInstance {
  return panel.root.findAll((item) => item.type === "button"
    && item.props.role === "tab"
    && renderedText(item).includes(label))[0]!;
}

function drawerButton(panel: ReactTestRenderer, selector: string): ReactTestInstance {
  return panel.root.findAll((item) => item.type === "button"
    && String(item.props.className ?? "").includes(selector))[0]!;
}

const branch = (): IdeaTreeNode[] => [
  treeNode({ childrenIds: ["n2"], hypothesis: "根假设", id: "n1", kind: "direction" }),
  treeNode({ depth: 1, hypothesis: "子假设", id: "n2", parentId: "n1", kind: "candidate", status: "done", score: 8.5 }),
];

test("a second press on the selected node closes its detail (#2429)", async () => {
  const panel = await mountTree(branch());
  try {
    assert.equal(detailSections(panel).length, 0, "nothing is open at first");
    assert.equal(nodeButton(panel, "根假设").props["aria-pressed"], false);

    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 1, "the first press opens the detail");
    assert.equal(nodeButton(panel, "根假设").props["aria-pressed"], true, "and the node reads as selected");

    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 0, "the second press closes it");
    assert.equal(nodeButton(panel, "根假设").props["aria-pressed"], false, "and the node stops reading as selected");
  } finally {
    panel.unmount();
  }
});

test("pressing another node moves the detail instead of opening a second one (#2429)", async () => {
  const panel = await mountTree(branch());
  try {
    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 1);
    assert.match(renderedText(detailSections(panel)[0]!), /根假设/u);

    await act(async () => { nodeButton(panel, "子假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 1, "one detail at a time");
    assert.match(renderedText(detailSections(panel)[0]!), /子假设/u);
    assert.equal(nodeButton(panel, "根假设").props["aria-pressed"], false, "the old node is no longer selected");
    assert.equal(nodeButton(panel, "子假设").props["aria-pressed"], true);

    await act(async () => { nodeButton(panel, "子假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 0, "and the same toggle closes the moved detail");
  } finally {
    panel.unmount();
  }
});

test("the node drawer stays below the panel header and above footer controls so both remain clickable", async () => {
  const panel = await mountTree(branch());
  try {
    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    const section = panel.root.findAll((item) => typeof item.type === "string"
      && String(item.props.className ?? "").includes("idea-panel"))[0]!;
    const overlay = panel.root.findAll((item) => String(item.props.className ?? "") === "idea-drawer-overlay")[0]!;
    const actions = panel.root.findAll((item) => String(item.props.className ?? "") === "idea-panel-actions")[0]!;
    assert.match(String(section.props.className), /has-footer-actions/u, "resumable research marks footer actions present");
    assert.equal(actions.findAll((item) => item === overlay).length, 0, "the footer is not inside the drawer subtree");

    const drawer = ruleBody(".idea-drawer-overlay");
    assert.match(drawer, /position:\s*fixed/u, "the drawer spans the viewport height across the panel content");
    assert.match(drawer, /top:\s*calc\(var\(--d-head,\s*68px\)\s*\+\s*58px\)/u, "when docked, the drawer starts below the workspace and panel headers");
    assert.match(drawer, /bottom:\s*0/u, "the drawer reaches the bottom when no footer actions are rendered");

    const fullscreenDrawer = ruleBody(".idea-panel.is-fullscreen .idea-drawer-overlay");
    assert.match(fullscreenDrawer, /top:\s*52px/u, "in fullscreen mode, the drawer starts directly below the 52px panel header");

    const headerCss = ruleBody(".idea-panel-header");
    assert.match(headerCss, /z-index:\s*396/u, "header controls (全屏 / 关闭) sit above the drawer z-index");

    const withFooter = ruleBody(".idea-panel.has-footer-actions .idea-drawer-overlay");
    assert.match(withFooter, /bottom:\s*\d+px/u, "when footer buttons exist, the drawer stops above them");
    const footerCss = ruleBody(".idea-panel-actions");
    assert.match(footerCss, /z-index:\s*396/u, "footer controls sit above the drawer z-index");
  } finally {
    panel.unmount();
  }

  // Completed research has no footer controls, so the drawer extends all the way to bottom: 0.
  const completed = await mountTree(branch(), { status: "completed" });
  try {
    const section = completed.root.findAll((item) => typeof item.type === "string"
      && String(item.props.className ?? "").includes("idea-panel"))[0]!;
    assert.doesNotMatch(String(section.props.className), /has-footer-actions/u, "completed research lets the drawer span down to the bottom edge");
  } finally {
    completed.unmount();
  }
});

test("an interrupted candidate still marked running is shown as failed with its activity/research reason", async () => {
  const nodes = [
    treeNode({ childrenIds: ["c1"], hypothesis: "根方向", id: "d1", kind: "direction", status: "done" }),
    treeNode({ depth: 1, hypothesis: "模型报错候选", id: "c1", kind: "candidate", parentId: "d1", status: "running", pruneReason: null }),
  ];
  const panel = await mountTree(nodes, {
    status: "interrupted",
    currentNodeId: "c1",
    reason: "research interrupted",
    activities: [
      {
        role: "design",
        nodeId: "c1",
        round: 1,
        status: "failed",
        startedAt: "2026-12-17T08:00:00Z",
        finishedAt: "2026-12-17T08:00:05Z",
        error: "Rate limit exceeded (429)",
      },
    ],
  });
  try {
    const card = nodeButton(panel, "模型报错候选");
    assert.match(String(card.props.className), /is-failed-card/u, "the interrupted running candidate renders as failed");
    assert.ok(renderedText(card).includes(t.detail.retryTag), "the candidate card shows the retry tag");

    await act(async () => { card.props.onClick(); });
    const banner = panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-error-banner"))[0]!;
    assert.equal(banner.props.role, "alert");
    assert.ok(
      renderedText(banner).includes("Rate limit exceeded (429)"),
      "the drawer error banner surfaces the failed activity error",
    );
    assert.ok(
      renderedText(detailSections(panel)[0]!).includes(t.detail.status.failed),
      "the drawer status subtitle shows failed rather than running",
    );
  } finally {
    panel.unmount();
  }
});

test("a completed research status strip does not repeat 已完成 three times while keeping live phase labels", async () => {
  const completed = await mountTree(branch(), { status: "completed", phase: "complete", round: 3, tokens: 957655, usageKnown: true });
  try {
    const strip = completed.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel-status-strip"))[0]!;
    assert.equal(strip.props["data-research-status"], "completed", "exposes stable status data attribute");
    assert.equal(strip.findAll((item) => String(item.props.className ?? "").includes("sr-only")).length, 0, "does not rely on hidden sr-only status text");
    const pills = strip.findAll((item) => String(item.props.className ?? "").includes("idea-progress-pill"));
    assert.equal(pills.some((pill) => renderedText(pill).includes(t.status.completed)), false, "no redundant status/phase 已完成 pills");
    assert.ok(renderedText(strip).includes(t.panelStatus.completed), "keeps the single heading 研究已完成");
    assert.ok(renderedText(strip).includes(t.round(3)), "keeps round info");
  } finally {
    completed.unmount();
  }

  const running = await mountTree(branch(), { status: "running", phase: "design", round: 1 });
  try {
    const strip = running.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel-status-strip"))[0]!;
    assert.equal(strip.props["data-research-status"], "running");
    const pills = strip.findAll((item) => String(item.props.className ?? "").includes("idea-progress-pill"));
    assert.equal(pills.some((pill) => renderedText(pill).includes(t.role.design)), true, "active phase pill stays visible while running");
    assert.equal(pills.some((pill) => String(pill.props.className ?? "").includes("is-status")), false, "no separate status pill duplicates the heading");
  } finally {
    running.unmount();
  }
});

test("an interrupted research whose currentNodeId is a done candidate with a failed propagate activity keeps it completed", async () => {
  const nodes = [
    treeNode({ childrenIds: ["c-done"], hypothesis: "根方向", id: "d1", kind: "direction", status: "done" }),
    treeNode({ depth: 1, hypothesis: "已完成高分候选", id: "c-done", kind: "candidate", parentId: "d1", status: "done", score: 8.75 }),
  ];
  const panel = await mountTree(nodes, {
    status: "interrupted",
    currentNodeId: "c-done",
    reason: "propagate: model timed out",
    activities: [
      {
        role: "propagate",
        nodeId: "c-done",
        round: 1,
        status: "failed",
        startedAt: "2026-12-17T08:00:00Z",
        finishedAt: "2026-12-17T08:00:05Z",
        error: "propagate failed",
      },
    ],
  });
  try {
    const card = nodeButton(panel, "已完成高分候选");
    assert.doesNotMatch(String(card.props.className), /is-failed-card/u, "done candidate is not mislabeled as failed");
    assert.match(String(card.props.className), /is-recommended/u, "done high-score candidate keeps its recommended badge");
    assert.equal(renderedText(card).includes(t.detail.retryTag), false, "done candidate does not show retry tag");

    await act(async () => { card.props.onClick(); });
    assert.equal(
      panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-error-banner")).length,
      0,
      "done candidate drawer shows no false failure banner",
    );
    assert.ok(
      renderedText(detailSections(panel)[0]!).includes(t.detail.status.done),
      "drawer status stays completed",
    );
  } finally {
    panel.unmount();
  }
});

test("an interrupted candidate without activity error falls back to research.reason", async () => {
  const nodes = [
    treeNode({ hypothesis: "中断候选", id: "c2", kind: "candidate", status: "running", pruneReason: null }),
  ];
  const panel = await mountTree(nodes, {
    status: "interrupted",
    currentNodeId: "c2",
    reason: "Model service unavailable",
    activities: [],
  });
  try {
    await act(async () => { nodeButton(panel, "中断候选").props.onClick(); });
    const banner = panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-error-banner"))[0]!;
    assert.ok(renderedText(banner).includes("Model service unavailable"));
  } finally {
    panel.unmount();
  }
});

test("the same toggle holds while the panel is full screen (#2429)", async () => {
  const panel = await mountTree(branch());
  try {
    const fullscreenButton = panel.root.findAll((item) => item.type === "button"
      && item.props["aria-label"] === t.fullscreen)[0]!;
    await act(async () => { fullscreenButton.props.onClick(); });
    const section = panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel"))[0]!;
    assert.match(String(section.props.className), /is-fullscreen/u, "the mode is on");

    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 1, "a press opens the detail in full screen too");
    await act(async () => { nodeButton(panel, "根假设").props.onClick(); });
    assert.equal(detailSections(panel).length, 0, "and the second press closes it there");
  } finally {
    panel.unmount();
  }
});

test("a startup 503 retries automatically and clears the panel notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const api = {
    request: async () => {
      reads += 1;
      if (reads === 1) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      return view("paused", "提升膜通量");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  try {
    await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
    await act(async () => { await flush(); });
    assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
    assert.equal(reads, 1);

    await act(async () => { t.mock.timers.tick(1_000); await flush(); });
    assert.equal(reads, 2, "the panel re-read on its own");
    const text = JSON.stringify(panel.toJSON());
    assert.equal(text.includes("尚未就绪"), false, "the notice clears once the read answers");
    assert.match(text, /提升膜通量/);
  } finally {
    panel?.unmount();
    t.mock.timers.reset();
  }
});

test("an Evolve ready transition re-reads a panel that hit the startup 503", async () => {
  let reads = 0;
  const api = {
    request: async () => {
      reads += 1;
      if (reads === 1) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      return view("paused", "提升膜通量");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, evolveReady: false, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
  assert.equal(reads, 1);

  await act(async () => { panel.update(React.createElement(IdeaResearchPanel, { client: api, evolveReady: true, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.equal(reads, 2);
  const text = JSON.stringify(panel.toJSON());
  assert.equal(text.includes("尚未就绪"), false);
  assert.match(text, /提升膜通量/);
  panel.unmount();
});

test("a 503 on the live stream retries, re-reads and reconnects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let streams = 0;
  const stopped = {
    ...view("completed"),
    research: { ...view("running").research, status: "completed", usageKnown: true, tokens: 900 },
    // The first frame of a stream is the whole tree; later frames are deltas.
    graph: { ...view("completed").graph, full: true, removed: [] },
  };
  const api = {
    request: async () => {
      reads += 1;
      return view("running");
    },
    fetchStream: async () => {
      streams += 1;
      if (streams === 1) throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      return new Response(`data: ${JSON.stringify(stopped)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  try {
    await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" })); });
    await act(async () => { await flush(); });
    assert.match(JSON.stringify(panel.toJSON()), /尚未就绪/);
    assert.equal(reads, 1);
    assert.equal(streams, 1);

    await act(async () => { t.mock.timers.tick(1_000); await flush(30); });
    assert.equal(reads, 2, "the panel re-read the research before reconnecting");
    assert.equal(streams, 2, "the stream was resubscribed after recovery");
    const text = JSON.stringify(panel.toJSON());
    assert.equal(text.includes("尚未就绪"), false);
    assert.match(text, /已完成/, "the reconnected stream's frame replaced the unavailable notice");
  } finally {
    panel?.unmount();
    t.mock.timers.reset();
  }
});

test("a ready transition while the panel read is in flight queues one follow-up read", async () => {
  let reads = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const api = {
    request: async () => {
      reads += 1;
      if (reads === 1) {
        await held;
        throw new ApiRequestError("Evolve is not initialized or unavailable", 503);
      }
      return view("paused", "提升膜通量");
    },
    fetchStream: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  } as unknown as ApiClient;
  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(React.createElement(IdeaResearchPanel, { client: api, evolveReady: false, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.equal(reads, 1);

  await act(async () => { panel.update(React.createElement(IdeaResearchPanel, { client: api, evolveReady: true, sessionId: "s1", researchId: "research-1" })); });
  await act(async () => { await flush(); });
  assert.equal(reads, 1, "no second read overlaps the in-flight one");

  await act(async () => { release(); await flush(); });
  assert.equal(reads, 2, "the follow-up read runs after the first settles");
  assert.equal(JSON.stringify(panel.toJSON()).includes("尚未就绪"), false);
  panel.unmount();
});

test("the overview tab shows the whole-precision best score and the graph metrics", async () => {
  const nodes = [
    treeNode({
      childrenIds: ["n2", "n3", "n4"],
      hypothesis: "根方向",
      id: "n1",
      kind: "direction",
      status: "done",
    }),
    treeNode({ depth: 1, hypothesis: "高分候选", id: "n2", kind: "candidate", parentId: "n1", score: 0.8125, status: "done" }),
    treeNode({ depth: 1, hypothesis: "次优候选", id: "n3", kind: "candidate", parentId: "n1", score: 0.4567, status: "done" }),
    treeNode({ depth: 1, hypothesis: "待执行候选", id: "n4", kind: "candidate", parentId: "n1", status: "pending" }),
  ];
  const panel = await mountTree(nodes, { tokens: 9000, usageKnown: true });
  try {
    assert.equal(panelTab(panel, t.tabs.tree).props["aria-selected"], true, "the tree tab is the default");
    assert.equal(panelTab(panel, t.tabs.overview).props["aria-selected"], false);
    assert.equal(panel.root.findAllByType(IdeaTreeView).length, 1);
    assert.equal(metricCell(panel, t.metrics.bestScore), undefined, "the best score is an overview metric");
    assert.equal(panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel-legend")).length, 1);

    await act(async () => { panelTab(panel, t.tabs.overview).props.onClick(); });

    assert.equal(panelTab(panel, t.tabs.tree).props["aria-selected"], false);
    assert.equal(panelTab(panel, t.tabs.overview).props["aria-selected"], true);
    assert.equal(panel.root.findAllByType(IdeaTreeView).length, 0, "the overview replaces the canvas");
    assert.equal(panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel-legend")).length, 0);
    assert.equal(panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-overview-pane")).length, 1);
    const overviewText = JSON.stringify(panel.toJSON());
    assert.match(overviewText, new RegExp(t.overview.title), "the overview names the task section");
    assert.match(overviewText, new RegExp(t.overview.taskHeading));
    assert.match(overviewText, /提升膜通量/u, "the objective stays readable in the overview");
    assert.equal(metricValue(panel, t.metrics.bestScore), "0.8125", "full precision, not 0.81");
    assert.equal(metricValue(panel, t.metrics.recommendedCount), "1");
    assert.equal(metricValue(panel, t.metrics.validNodes), "3/4");
    assert.equal(metricValue(panel, t.metrics.depth), "2");
    assert.equal(metricValue(panel, t.metrics.tokens), "9.0K");

    await act(async () => { panelTab(panel, t.tabs.tree).props.onClick(); });
    assert.equal(panel.root.findAllByType(IdeaTreeView).length, 1, "the tree comes back");
    assert.equal(panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-panel-legend")).length, 1);
    assert.equal(metricCell(panel, t.metrics.bestScore), undefined);
  } finally {
    panel.unmount();
  }
});

test("the recommended candidate is badged and selecting it highlights only its lineage", async () => {
  const nodes = [
    treeNode({ childrenIds: ["n2", "n3"], hypothesis: "根方向", id: "n1", kind: "direction", status: "done" }),
    treeNode({ depth: 1, hypothesis: "推荐候选", id: "n2", kind: "candidate", parentId: "n1", score: 0.8125, status: "done" }),
    treeNode({ depth: 1, hypothesis: "普通候选", id: "n3", kind: "candidate", parentId: "n1", score: 0.4567, status: "done" }),
  ];
  const panel = await mountTree(nodes);
  try {
    const recommended = nodeButton(panel, "推荐候选");
    const normal = nodeButton(panel, "普通候选");
    assert.match(String(recommended.props.className), /is-recommended/u);
    assert.ok(renderedText(recommended).includes(t.detail.recommended), "the badge says 推荐");
    assert.doesNotMatch(String(normal.props.className), /is-recommended/u);

    await act(async () => { nodeButton(panel, "推荐候选").props.onClick(); });
    assert.match(String(nodeButton(panel, "根方向").props.className), /is-on-path/u, "the ancestor is on the selected path");
    assert.match(String(nodeButton(panel, "推荐候选").props.className), /is-on-path/u, "the selected node is on its own path");
    assert.match(String(nodeButton(panel, "普通候选").props.className), /is-dimmed/u, "the sibling is dimmed");
    const drawerBadge = panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-recommended"))[0]!;
    assert.ok(renderedText(drawerBadge).includes(t.detail.recommended), "the drawer repeats the recommendation");
  } finally {
    panel.unmount();
  }
});

test("failed and pending cards stay distinct and the drawer retries or closes", async () => {
  const nodes = [
    treeNode({ hypothesis: "失败候选", id: "f1", kind: "candidate", pruneReason: "模型超时", status: "failed" }),
    treeNode({ hypothesis: "排队候选", id: "p1", kind: "candidate", status: "pending" }),
  ];
  const panel = await mountTree(nodes);
  try {
    const failedCard = nodeButton(panel, "失败候选");
    const pendingCard = nodeButton(panel, "排队候选");
    assert.match(String(failedCard.props.className), /is-failed-card/u);
    assert.ok(renderedText(failedCard).includes(t.detail.retryTag), "the failed card carries the retry tag");
    assert.match(String(pendingCard.props.className), /is-pending-card/u);
    assert.ok(renderedText(pendingCard).includes(t.detail.pendingHint), "the pending card says it is queued");

    await act(async () => { nodeButton(panel, "失败候选").props.onClick(); });
    const banner = panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-error-banner"))[0]!;
    assert.equal(banner.props.role, "alert");
    assert.ok(renderedText(banner).includes(t.detail.failedBanner("模型超时")));
    const retry = drawerButton(panel, "idea-drawer-retry-btn");
    assert.ok(renderedText(retry).includes(TEXT.ideaTree.clickRetry), "the drawer offers the retry action");
    const close = drawerButton(panel, "idea-drawer-close");
    assert.equal(close.props["aria-label"], t.detail.close);
    await act(async () => { close.props.onClick(); });
    assert.equal(detailSections(panel).length, 0, "closing puts the drawer away");

    await act(async () => { nodeButton(panel, "排队候选").props.onClick(); });
    assert.equal(detailSections(panel).length, 1);
    assert.ok(renderedText(detailSections(panel)[0]!).includes(t.detail.search.queued));
    assert.equal(panel.root.findAll((item) => String(item.props.className ?? "").includes("idea-drawer-error-banner")).length, 0);
  } finally {
    panel.unmount();
  }
});

test("moving the drawer to another node resets its stage sections", async () => {
  const nodes = [
    treeNode({ childrenIds: ["n2", "n3"], hypothesis: "根方向", id: "n1", kind: "direction", status: "done" }),
    treeNode({
      depth: 1,
      hypothesis: "带汇总",
      id: "n2",
      kind: "candidate",
      parentId: "n1",
      stages: { aggregate: { score: 0.8125, text: "新汇总" } },
      status: "done",
    }),
    treeNode({ depth: 1, hypothesis: "无汇总", id: "n3", kind: "candidate", parentId: "n1", status: "done" }),
  ];
  const stageHead = (title: string) => panel.root.findAll((item) => item.type === "button"
    && String(item.props.className ?? "").includes("idea-drawer-section-head")
    && renderedText(item).includes(title))[0]!;
  const panel = await mountTree(nodes);
  try {
    await act(async () => { nodeButton(panel, "带汇总").props.onClick(); });
    assert.equal(stageHead(t.detail.aggregate).props["aria-expanded"], true, "a node with an aggregate opens that section");
    assert.ok(renderedText(detailSections(panel)[0]!).includes("新汇总"));

    await act(async () => { nodeButton(panel, "无汇总").props.onClick(); });
    assert.ok(renderedText(detailSections(panel)[0]!).includes("无汇总"));
    assert.equal(stageHead(t.detail.aggregate).props["aria-expanded"], false, "the next node does not inherit the open section");
  } finally {
    panel.unmount();
  }
});

test("a drawer retry while continue is in flight sends one request and re-enables on return", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const api = nodeClient(
    [treeNode({ hypothesis: "失败候选", id: "f1", kind: "candidate", pruneReason: "模型超时", status: "failed" })],
    async () => { await gate; },
  );
  const panel = await renderPanel(api);
  try {
    await act(async () => { nodeButton(panel, "失败候选").props.onClick(); });
    const retry = () => drawerButton(panel, "idea-drawer-retry-btn");
    await act(async () => { retry().props.onClick(); retry().props.onClick(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1, "the second press is ignored while busy");
    assert.equal(retry().props.disabled, true, "the retry button is disabled while busy");
    await act(async () => { retry().props.onClick(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1);

    await act(async () => { release(); await flush(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1);
    assert.equal(retry().props.disabled, false, "the retry button recovers after the control returns");
  } finally {
    panel.unmount();
  }
});

test("the footer resume while continue is in flight sends one request and re-enables on return", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const api = nodeClient(branch(), async () => { await gate; });
  const panel = await renderPanel(api);
  try {
    const resume = () => panel.root.findAll((item) => item.type === "button"
      && renderedText(item).includes(t.resume))[0]!;
    await act(async () => { resume().props.onClick(); resume().props.onClick(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1, "the second press is ignored while busy");
    assert.equal(resume().props.disabled, true, "the footer button is disabled while busy");
    await act(async () => { resume().props.onClick(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1);

    await act(async () => { release(); await flush(); });
    assert.equal(api.calls.filter((call) => call.operation === "continue").length, 1);
    assert.equal(resume().props.disabled, false, "the footer button recovers after the control returns");
  } finally {
    panel.unmount();
  }
});
