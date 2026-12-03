// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type { IdeaResearchView } from "@sciencediscovery/schema";
import { IdeaResearchPanel, objectiveOverflows } from "../src/views/idea/IdeaResearchPanel.js";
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

/** A header that is four lines tall with far more text inside it: the metrics a
 *  `-webkit-line-clamp` box reports when the clamp is really cutting the text. */
const CLAMPED = { clientHeight: 84, scrollHeight: 378 };

/** `react-test-renderer` has no layout, so a ref gets whatever `createNodeMock`
 *  returns for the element. Only the objective heading needs a box. */
function nodeMockFor(box: { clientHeight: number; scrollHeight: number } | null) {
  return (element: { type: unknown }) => (element.type === "h2" && box !== null ? { ...box } : null);
}

async function renderWithBox(objective: string, box: { clientHeight: number; scrollHeight: number } | null) {
  const api = fakeClient({ objective });
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(
      React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" }),
      { createNodeMock: nodeMockFor(box) },
    );
  });
  await act(async () => { await flush(); });
  return panel;
}

function objectiveHeading(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "h2")[0]!;
}

function objectiveToggle(panel: ReactTestRenderer) {
  return panel.root.findAll((node) => node.type === "button" && node.props.className === "idea-panel-objective-toggle")[0];
}

const LONG_OBJECTIVE = "评估不同预处理工艺对水处理膜通量衰减的影响，并给出最优参数组合与运行条件。".repeat(9);

test("a long objective cannot spend the column: it is clamped and the body keeps a floor (#1643)", async () => {
  const css = await readFile(new URL("../src/styles/idea-tree.css", import.meta.url), "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, `${selector} exists`);
    return css.slice(start, css.indexOf("}", start));
  };

  // The panel used to forbid scrolling, so a header that outgrew the tab hid
  // the canvas and the controls with nothing able to reach them.
  const panel = rule(".idea-panel");
  assert.match(panel, /overflow-y:\s*auto/, "the panel scrolls as the residual path");
  assert.doesNotMatch(panel, /overflow:\s*hidden/, "the panel no longer hides what overflows it");
  assert.match(panel, /overflow-x:\s*hidden/);

  // A floor under the drawing's column: `min-height: 0` is what let flex
  // squeeze the canvas to nothing once the header was large.
  const body = rule(".idea-panel-body");
  const floor = /min-height:\s*(\d+)px/.exec(body);
  assert.ok(floor, "the canvas column carries a min-height");
  assert.ok(Number(floor[1]) >= 200, `the canvas keeps a usable height (${floor[1]}px >= 200px)`);

  // The primary fix: the objective itself is bounded, with an explicit way to
  // read the rest.
  const objective = rule(".idea-panel-header h2.idea-panel-objective");
  assert.match(objective, /-webkit-line-clamp:\s*4/, "the objective is four lines");
  assert.match(objective, /max-height:\s*84px/, "four 21px lines is the bound an engine without line-clamp gets");
  assert.match(objective, /overflow:\s*hidden/);
  assert.match(rule(".idea-panel-header h2.idea-panel-objective.is-expanded"), /max-height:\s*189px/,
    "expanded, the text scrolls in the header instead of growing the column without end");

  // The heading wrapper has to stay layout-neutral: as a flex container it
  // turned the eyebrow into an item with its own 16.5px line box, lifted the h2
  // by 4.5px and took the short-objective header from 44px to 39.5px.
  const heading = rule(".idea-panel-heading");
  assert.doesNotMatch(heading, /display:\s*(inline-)?flex/,
    "the heading is a block, so the eyebrow keeps the line box a short objective was measured with");
  assert.match(heading, /min-width:\s*0/, "a long unbroken objective still shrinks to the column");
});

test("expanding the clamped objective keeps the whole brief readable", async () => {
  const panel = await renderWithBox(LONG_OBJECTIVE, CLAMPED);
  const heading = objectiveHeading(panel);
  assert.equal(String(heading.children.join("")), LONG_OBJECTIVE, "the clamp is visual: the header still holds every character");
  assert.equal(heading.props.className, "idea-panel-objective");

  const toggle = objectiveToggle(panel);
  assert.ok(toggle, "the clamp is cut, so it says how to read the rest");
  assert.equal(String(toggle.props.children), t.expand);
  assert.equal(toggle.props["aria-expanded"], false);
  assert.equal(toggle.props["aria-controls"], heading.props.id, "the control names the text it expands");

  await act(async () => { toggle.props.onClick(); });
  assert.equal(objectiveHeading(panel).props.className, "idea-panel-objective is-expanded");
  assert.equal(String(objectiveToggle(panel)!.props.children), t.collapse);
  assert.equal(String(objectiveHeading(panel).children.join("")), LONG_OBJECTIVE, "展开 shows the brief, it does not replace it");

  await act(async () => { objectiveToggle(panel)!.props.onClick(); });
  assert.equal(objectiveHeading(panel).props.className, "idea-panel-objective");
});

test("a short objective keeps today's header: no control that would reveal nothing", async () => {
  const panel = await renderWithBox("提升膜通量", { clientHeight: 21, scrollHeight: 21 });
  assert.equal(objectiveToggle(panel), undefined);
  assert.equal(String(objectiveHeading(panel).children.join("")), "提升膜通量");
  panel.unmount();
});

test("the clamp measurement follows the heading restored after a 503", async () => {
  /** One entry per attached observer: the node it watches and whether the panel
   *  let go of it. A stub, because `react-test-renderer` has no layout. */
  class StubObserver {
    node: { clientHeight: number; scrollHeight: number } | undefined;
    disconnected = false;
    constructor(readonly callback: () => void) { observers.push(this); }
    observe(node: { clientHeight: number; scrollHeight: number }) { this.node = node; }
    disconnect() { this.disconnected = true; }
  }
  const observers: StubObserver[] = [];
  /** Every heading is a new element, so every mount is a new mocked box. It
   *  starts exactly four lines tall: nothing is cut and no control is offered. */
  const boxes: Array<{ clientHeight: number; scrollHeight: number }> = [];

  const api = {
    request: async () => view("running", LONG_OBJECTIVE),
    fetchStream: async () => { throw new ApiRequestError("Evolve is not initialized or unavailable", 503); },
  } as unknown as ApiClient;

  const globals = globalThis as { ResizeObserver?: unknown };
  const previous = globals.ResizeObserver;
  globals.ResizeObserver = StubObserver;
  try {
    let panel!: ReactTestRenderer;
    await act(async () => {
      panel = create(React.createElement(IdeaResearchPanel, { client: api, sessionId: "s1", researchId: "research-1" }), {
        createNodeMock: (element: { type: unknown }) => {
          if (element.type !== "h2") return null;
          const box = { clientHeight: 84, scrollHeight: 84 };
          boxes.push(box);
          return box;
        },
      });
    });
    await act(async () => { await flush(); });
    // The event stream answers 503, so the panel renders its prerequisite notice
    // and the heading that was measured is unmounted.
    assert.equal(panel.root.findAll((node) => node.type === "h2").length, 0, "the 503 replaces the section");
    assert.equal(observers.length, 1, "the first heading was measured");
    assert.equal(observers[0]!.node, boxes[0]);
    assert.equal(observers[0]!.disconnected, true, "the removed heading is no longer measured");

    await act(async () => { buttonWith(panel, t.retry).props.onClick(); });
    await act(async () => { await flush(); });
    assert.equal(panel.root.findAll((node) => node.type === "h2").length, 1, "重试 restores the section");
    assert.equal(boxes.length, 2, "the restored heading is a different element");
    assert.notEqual(boxes[1], boxes[0]);
    // The whole point: the measurement follows the element that is on screen, so
    // a panel that is narrowed after the recovery still offers 展开.
    assert.equal(observers.length, 2, "the measurement re-attached to the restored heading");
    assert.equal(observers[1]!.node, boxes[1], "it observes the heading the reader sees");
    assert.equal(observers[1]!.disconnected, false);
    assert.notEqual(observers[1]!.node, boxes[0], "it does not keep measuring the heading that was removed");

    // At this box the clamp cuts nothing, so there is nothing to offer...
    assert.equal(objectiveToggle(panel), undefined, "no control while the objective fits");
    // ...and once the column narrows under the same heading, the restored
    // measurement is what notices and offers it.
    boxes[1]!.scrollHeight = 378;
    await act(async () => { observers[1]!.callback(); });
    assert.equal(String(objectiveToggle(panel)!.props.children), t.expand, "the restored heading is measured");
    panel.unmount();
  } finally {
    globals.ResizeObserver = previous;
  }
});

test("only a box whose scroll height exceeds its client height counts as clamped", () => {
  assert.equal(objectiveOverflows({ clientHeight: 84, scrollHeight: 378 }), true);
  assert.equal(objectiveOverflows({ clientHeight: 84, scrollHeight: 84 }), false);
  assert.equal(objectiveOverflows({ clientHeight: 84, scrollHeight: 85 }), false, "a pixels-worth of rounding is not hidden text");
});
