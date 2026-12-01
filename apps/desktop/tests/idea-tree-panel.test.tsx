// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type { IdeaResearchView } from "@sciencediscovery/schema";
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
      id: "research-1", objective, status, phase: "design", round: 1,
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
  assert.match(text, /设计候选/);
  assert.match(text, /token 用量未上报/);
  panel.unmount();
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

test("a pausing research names the model call it waits for, and counts on its own clock", async () => {
  const api = fakeClient({
    status: "pausing",
    researchPatch: {
      activities: [{
        error: null, finishedAt: null, nodeId: "node-7", role: "ideate", round: 1,
        startedAt: new Date(Date.now() - 42_000).toISOString(), status: "running",
      }],
      pendingStop: "pause",
    },
  });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());

  assert.ok(text.includes(t.waiting.call(t.phase.ideate, 42)), "the wait names the in-flight call and its 42 s runtime");
  assert.ok(text.includes("该调用已运行 42 秒"), "the span is the call's runtime, not a wait since the click");
  assert.equal(text.includes("已等待"), false, "it does not claim to measure the wait since the click");
  assert.ok(text.includes(t.waiting.node("node-7")), "the node is named when the activity carries one");
  assert.ok(text.includes(t.waiting.note("pause", 1)), "it says the request is not aborted and what a queued stop does");
  assert.ok(text.includes("「暂停」会在这次调用返回后生效"), "a queued pause is described as a pause, not as an end");
  assert.equal(text.includes("「结束」会在这次调用返回后生效"), false, "the pause note does not promise an end");
  assert.ok(text.includes(t.waiting.pendingPause(1)), "the queued pause is visible, not implied");
  assert.equal(text.includes("1230"), false, "the transport timeout is not printed as a maximum wait");
  assert.equal(text.includes("20 分钟"), false, "the proxy ceiling is not printed as a maximum wait");

  const reads = api.calls.length;
  // No frame arrives during the call; only the panel's own clock moves the value.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_300)); });
  assert.ok(
    JSON.stringify(panel.toJSON()).includes(t.waiting.call(t.phase.ideate, 43)),
    "the elapsed time advances a second without a new research frame",
  );
  assert.equal(api.calls.length, reads, "the tick needed neither a refetch nor a frame");
  panel.unmount();
});

test("several in-flight calls are named as a count, anchored on the oldest", async () => {
  const api = fakeClient({
    status: "pausing",
    researchPatch: {
      activities: [
        {
          error: null, finishedAt: null, nodeId: "node-3", role: "design", round: 1,
          startedAt: new Date(Date.now() - 42_000).toISOString(), status: "running",
        },
        {
          error: null, finishedAt: null, nodeId: "node-4", role: "novelty", round: 1,
          startedAt: new Date(Date.now() - 20_000).toISOString(), status: "running",
        },
      ],
      pendingStop: "end",
      template: { id: "water", label: "水处理材料", assessors: [{ id: "novelty", label: "新颖性" }] },
    },
  });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());

  assert.ok(text.includes(t.waiting.calls(2, t.phase.design, 42)), "it names the oldest call and the count");
  assert.equal(text.includes(t.waiting.call(t.phase.design, 42)), false, "it does not claim a single call");
  assert.ok(text.includes(t.waiting.note("end", 2)), "the end note waits for all the calls that were sent");
  assert.ok(text.includes(t.waiting.pendingEnd(2)), "the queued end is plural too");
  assert.equal(text.includes(t.waiting.note("pause", 2)), false, "the plural end note does not promise a pause");
  assert.ok(text.includes(t.waiting.node("node-3")), "the oldest call's node is named");

  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_300)); });
  assert.ok(
    JSON.stringify(panel.toJSON()).includes(t.waiting.calls(2, t.phase.design, 43)),
    "the elapsed value is anchored on the oldest call",
  );
  panel.unmount();
});

test("a queued end is distinguishable from a pause the engine has not noticed", async () => {
  const api = fakeClient({
    status: "pausing",
    researchPatch: {
      activities: [{
        error: null, finishedAt: null, nodeId: null, role: "design", round: 1,
        startedAt: "2026-11-18T00:00:00Z", status: "running",
      }],
      pendingStop: "end",
    },
  });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes(t.waiting.pendingEnd(1)), "the end is shown as queued for the return of the call");
  assert.equal(text.includes(t.waiting.pendingPause(1)), false, "it is not mistaken for a queued pause");
  assert.ok(text.includes("「结束」会在这次调用返回后生效"), "the note says the queued end applies when the call returns");
  assert.equal(text.includes("「暂停」会在这次调用返回后生效"), false, "the end note does not promise a pause");
  panel.unmount();
});

test("a paused research shows neither the wait nor a queued stop", async () => {
  const api = fakeClient({
    status: "paused",
    researchPatch: {
      // Leftovers from the pause request: the status, not the payload, decides
      // that the wait is over.
      activities: [{
        error: null, finishedAt: "2026-11-18T00:00:42Z", nodeId: null, role: "ideate", round: 1,
        startedAt: "2026-11-18T00:00:00Z", status: "stopped",
      }],
      pendingStop: "end",
    },
  });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());
  assert.equal(text.includes(t.waiting.note("pause", 1)), false, "the wait line is gone");
  assert.equal(text.includes(t.waiting.note("end", 1)), false, "neither queued-stop sentence is left behind");
  assert.equal(text.includes(t.waiting.pendingEnd(1)), false, "the queued-end line is gone");
  assert.equal(/已运行 \d+ 秒/.test(text), false, "no elapsed count is left behind");
  panel.unmount();
});

test("an emitted engine phase renders its localized label, not the raw token", async () => {
  const api = fakeClient({ status: "completed", researchPatch: { phase: "ideate" } });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes(t.phase.ideate), "the ideate phase is translated");
  assert.equal(text.includes("ideate"), false, "the raw engine token is not printed");
  panel.unmount();
});

test("an assessor template id renders the label frozen on the research template", async () => {
  const api = fakeClient({
    status: "completed",
    researchPatch: {
      phase: "novelty",
      template: { id: "water", label: "水处理材料", assessors: [{ id: "novelty", label: "新颖性" }] },
    },
  });
  const panel = await renderPanel(api);
  const text = JSON.stringify(panel.toJSON());
  assert.ok(text.includes("新颖性"), "the assessor id is resolved through research.template.assessors");
  assert.equal(text.includes("novelty"), false, "the raw assessor id is not printed");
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
