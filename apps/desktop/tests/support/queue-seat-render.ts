// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register } from "node:module";
import React from "react";
import { DEFAULT_REVIEWER_SPECIALIST_LEVEL } from "@sciencediscovery/schema";
import { act, create, type ReactTestInstance } from "./dom-renderer.js";
import type { ModelProfile, Project, Session, SessionRun } from "../../src/api/types.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY, SIDEBAR_STORAGE_KEY } from "../../src/state/storage.js";
import { TEXT } from "../../src/text.js";

// F15: the composer must survive the queue emptying or filling — its draft,
// caret and pickers are component state that a remount would silently drop.
// The render keeps the wrapper element the same node and only toggles its
// class and the card, so the composer beneath is never remounted.

const storage = new Map<string, string>([[GUIDE_STORAGE_KEY, "1"], [LOCALE_STORAGE_KEY, "zh-CN"]]);
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
const fakeWindow = Object.assign(new EventTarget(), {
  innerWidth: 1440,
  localStorage,
  sdShell: { wizardIntroDone: true },
  location: { hash: "", pathname: "/", origin: "http://render.example.test" },
  history: { replaceState: () => {} },
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout,
  clearTimeout,
});
const fakeDocument = Object.assign(new EventTarget(), {
  documentElement: { lang: "" },
  visibilityState: "visible",
  querySelector: () => null,
  querySelectorAll: () => [] as Element[],
  getElementById: () => null,
  createElement: () => ({ style: {} as CSSStyleDeclaration, setAttribute: () => {} }),
});
Object.assign(globalThis, { React, window: fakeWindow, document: fakeDocument, localStorage, IS_REACT_ACT_ENVIRONMENT: true });
register("./render-css-loader.mjs", import.meta.url);
const { App } = await import("../../src/App.js");

const now = new Date().toISOString();
const initialToken = randomUUID();
const sessionId = randomUUID();
function model(id: string, name: string): ModelProfile {
  return { id, name, model: id, baseUrl: "https://models.example.test/v1", createdAt: now, updatedAt: now,
    hasApiToken: true, proxyPolicy: "inherit", vision: false };
}
const first = model("alpha", "Alpha model");
const withTask = process.argv[2] === "task";
const task = {
  id: "ui-task", sessionId, status: "succeeded", createdAt: now, startedAt: now, finishedAt: now,
  lastSeq: 0, candidates: 0, costCents: 0, tokens: 0, algorithm: "puct",
  goal: {
    statement: "Count files", modelId: first.id, schemaVersion: 2, engine: "stub", algorithm: "puct",
    budget: { candidateTimeoutSeconds: 60, expansions: 1, maxCostCents: 0, maxSeconds: 60, maxTokens: 100, maxTokensPerCall: 100, workers: 1 },
    frozen: [], scorecard: { hash: "fixture", criteria: [] },
  },
};
const indexPath = "/api/sessions/" + sessionId + "/research-cases/index";
const historyPath = "/api/sessions/" + sessionId + "/research-history";
const session: Session = {
  id: sessionId, projectId: "inbox", title: "Queued session", modelId: first.id,
  settingsOverrides: { modelId: first.id }, createdAt: now, updatedAt: now, approvalMode: "ask_for_dangerous",
  permissionEpochId: randomUUID(), reviewerAutomaticReviewEnabled: true, reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  enabledConnectorIds: [], enabledSkillIds: [], reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: true,
};
const inbox: Project = { id: "inbox", name: "Inbox", kind: "inbox", createdAt: now, remoteRunnerHostIds: [], settingsOverrides: {} };
const settings = { overrides: {}, effective: { modelId: first.id }, sources: {} };

// The queue the server reports. It starts with one live run and two queued
// rows; the case later empties the queued rows — the transition F15 reports —
// by answering the runs list without them.
let queued: SessionRun[] = [
  { id: "live", prompt: "first question", status: "running", queueOrder: 0, createdAt: now, updatedAt: now } as unknown as SessionRun,
  { id: "q1", prompt: "queued one", status: "queued", queueOrder: 1, createdAt: now, updatedAt: now } as unknown as SessionRun,
];
const calls: string[] = [];
const unexpected: string[] = [];
globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input), "http://render.example.test");
  const path = url.pathname;
  const method = init.method ?? "GET";
  calls.push(`${method} ${path}`);
  let result: unknown;
  if (url.hostname === "api.github.com") result = { stargazers_count: 1 };
  else if (/^\/api\/sessions\/[^/]+\/runs\/[^/]+\/cancel$/u.test(path) && method === "POST") {
    // The card's own ✕: the server answers the run back as cancelled, which
    // is the answer the queue's own read observes — the app removes the row
    // through the store, not through this fake's array.
    queued = queued.filter(run => run.id !== path.split("/")[5]);
    result = { id: path.split("/")[5], prompt: "queued one", status: "cancelled", queueOrder: 1, createdAt: now, updatedAt: now };
  } else if (path === "/api/health") result = { status: "ok" };
  else if (path === "/api/models") result = [first];
  else if (path === "/api/specialists" || path === "/api/skills") result = [];
  else if (path === "/api/providers") result = { providers: [], presets: [] };
  else if (path === "/api/settings") result = { ...settings, overrides: {} };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = withTask && url.searchParams.get("sessionId") === sessionId ? [task] : [];
  else if (withTask && method === "GET" && path === "/api/evolve/runs/ui-task/round") {
    result = { runId: task.id, sessionId, parentRunId: null, researchScopeId: null, origin: null,
      canContinue: false, reason: TEXT.evolve.continueRound.noRound, lastRound: null, nextItems: [] };
  } else if (withTask && method === "GET" && path === "/api/evolve/runs/ui-task/events"
    && new Headers(init.headers).get("accept") !== "text/event-stream") result = [];
  else if (withTask && method === "GET" && path === indexPath) {
    result = { scopeId: "project:inbox", counts: { pending: 0, building: 0, ready: 1, failed: 0 }, entries: [] };
  } else if (withTask && method === "GET" && path === historyPath) {
    result = { scopeId: "project:inbox", generation: 1, nativeVerified: false, channels: [] };
  }
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/background-tasks$/u.test(path)) result = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
  else if (path === "/api/inbox" && method === "POST") result = inbox;
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path) && method === "GET") result = [session];
  else if (/^\/api\/sessions\/[^/]+\/(artifact-directory|artifact-outputs|artifacts|execution-runs|files|runs)$/u.test(path)) {
    result = path.endsWith("/runs") ? queued : [];
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) result = { sessionId, totals: null, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/schedules$/u.test(path)) result = { schedules: [], total: 0 };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/configuration-requests$/u.test(path)) result = { items: [] };
  else if (/^\/api\/sessions\/[^/]+\/(artifact-reviews|reviewer-audit-tasks)$/u.test(path)) result = [];
  else if (path === "/api/reviewer-specialist/settings") result = { enabled: true, feedbackPolicy: "auto" };
  else if (/^\/api\/sessions\/[^/]+\/reviewer-specialist\/settings$/u.test(path)) result = { automaticReviewEnabled: true, level: DEFAULT_REVIEWER_SPECIALIST_LEVEL };
  else if (/^\/api\/sessions\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/sessions\/[^/]+$/u.test(path)) result = { ...session, messages: [], runs: queued };
  // The live run's wire: an open stream the case never closes (the run is
  // mid-answer for the whole render; only the queued rows change).
  else if (/\/runs\/[^/]+\/events$/u.test(path)) {
    const body = new ReadableStream<Uint8Array>({ start() { /* held open */ } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  } else {
    unexpected.push(`${method} ${path}`);
    return Response.json({ error: `Unexpected request: ${method} ${path}` }, { status: 500 });
  }
  return Response.json(result);
};

let renderer: ReturnType<typeof create> | undefined;
function root() { assert.ok(renderer); return renderer.root; }
function seat(): ReactTestInstance {
  const frames = root().findAllByType("div").filter(node => String(node.props.className).split(" ").includes("queue-seat"));
  const seats = root().findAllByType("div").filter(node => String(node.props.className).split(" ").includes("composer-seat"));
  const found = [...frames, ...seats];
  assert.equal(found.length, 1, "exactly one composer seat");
  const node = found[0];
  assert.ok(node);
  return node;
}
function textarea(): ReactTestInstance {
  const field = root().findAllByType("textarea");
  assert.equal(field.length, 1, "one composer textarea");
  const node = field[0];
  assert.ok(node);
  return node;
}

const memoryReads = () => calls.filter((call) => /\/(?:research-cases|research-history)(?:\/|$)/u.test(call));
const panels = ["case-index-status", "history-channel-status"];
const byClass = (parent: ReactTestInstance, name: string) => parent.findAll((node) =>
  typeof node.type === "string" && String(node.props.className ?? "").split(/\s+/u).includes(name));
function checkMemory(expanded: boolean, field: ReactTestInstance, draft = "draft the queue must keep") {
  const main = root().findByProps({ className: "main-area" });
  const right = root().findByProps({ "data-guide": "panel" });
  assert.equal(right.type, "aside");
  const scroll = right.findByProps({ className: "evolve-detail-scroll" });
  const card = scroll.findByProps({ className: "evolve-memory-card" });
  assert.equal(byClass(root(), "evolve-memory-card").length, 1);
  assert.equal(byClass(main, "evolve-memory-card").length, 0);
  const toggle = card.findByProps({ className: "evolve-memory-toggle" });
  assert.equal(toggle.type, "button");
  assert.equal(nodeToText(toggle).trim(), "Memory");
  assert.equal(toggle.props["aria-expanded"], expanded);
  for (const name of panels) {
    assert.equal(byClass(main, name).length, 0, name + " must stay out of the conversation");
    assert.equal(byClass(card, name).length, expanded ? 1 : 0, name + " belongs in the expanded card");
    assert.equal(byClass(root(), name).length, expanded ? 1 : 0, "no extra " + name);
  }
  assert.equal(seat().findByType("textarea"), field, "the same textarea stays mounted");
  assert.equal(field.props.value, draft, "the draft is untouched");
  return toggle;
}

async function click(button: ReactTestInstance) {
  const onClick = button.props.onClick;
  assert.ok(typeof onClick === "function");
  await act(async () => { await onClick(); });
}

try {
  await act(async () => { renderer = create(React.createElement(App, { initialToken })); });
  // The machine token plus a settings response naming the effective model
  // unlock the workspace on boot (the same state a configured reader is in),
  // with one project and one session whose runs list answers queued rows.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });

  // Open the session whose runs answer queued rows: the sidebar's session
  // button is the reader's own way in.
  const sessionButtons = root().findAllByProps({ className: "side-session" });
  assert.ok(sessionButtons.length >= 1, "the session row is rendered");
  const openHandler = sessionButtons[0]!.props.onClick;
  assert.ok(typeof openHandler === "function");
  // `openSession` is fire-and-forget from the button; its reads land in
  // stages, so flush a few rounds of microtasks and timers rather than
  // awaiting the call itself (the live run's held-open wire would keep it
  // pending, exactly as the queue suite's own harness notes).
  for (let round = 0; round < 6; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  }

  // With queued rows the seat stacks the card above the composer.
  assert.ok(String(seat().props.className).includes("queue-seat"), "queued rows stack the card over the composer");
  assert.equal(root().findAllByType("textarea").length, 1);

  // The reader types the next message into the card's composer.
  const before = textarea();
  await act(async () => {
    const change = before.props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "draft the queue must keep" } });
  });
  assert.equal(textarea().props.value, "draft the queue must keep", "the draft is in the field");

  // The reader removes the queued row through the card's own ✕ — the path
  // the app observes: the cancel answer says cancelled, the store removes the
  // row, and the wrapper swaps its class. The composer must keep its state
  // through all of it, not remount.
  const cancelButtons = root().findAllByProps({ "aria-label": TEXT.conversation.queuedCancel });
  assert.equal(cancelButtons.length, 1, "the queued row's own cancel button");
  const cancelClick = cancelButtons[0]!.props.onClick;
  assert.ok(typeof cancelClick === "function");
  await act(async () => { await cancelClick(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });

  assert.ok(String(seat().props.className).includes("composer-seat"),
    "the seat swapped its class without unmounting the composer");
  const after = textarea();
  assert.equal(after, before, "the composer instance survived the queue emptying (F15)");
  assert.equal(after.props.value, "draft the queue must keep", "the draft survived the queue emptying (F15)");
  // Even a task session must wait for the user to expand the Memory card.
  assert.ok(calls.includes("GET /api/evolve/runs"), "the session task list was checked");
  assert.deepEqual(memoryReads(), []);
  assert.equal(root().findAllByProps({ className: "history-channel-status" }).length, 0);
  assert.equal(root().findAllByProps({ className: "case-index-status" }).length, 0);
  if (withTask) {
    await click(root().findByProps({ className: "evolve-run-open" }));
    const collapsed = checkMemory(false, before);
    assert.deepEqual(memoryReads(), [], "opening task detail alone must not read Memory");
    assert.equal(collapsed.props["aria-expanded"], false);
    // Open a synthetic result through the callback App gives Conversation.
    // The task must take the right panel back without a separate Back click.
    const { Conversation } = await import("../../src/views/Conversation.js");
    const openTool = root().findByType(Conversation).props.onOpenTool;
    assert.ok(typeof openTool === "function");
    await act(async () => {
      openTool({
        toolId: "sample-count", id: "result", label: "Result", name: "Count files",
        status: "completed", content: "Fixture count: 3",
      });
    });
    const toolPanel = root().findByProps({ "data-guide": "panel" });
    assert.equal(toolPanel.type, "aside");
    const detail = toolPanel.findByProps({ className: "tool-detail" });
    assert.equal(nodeToText(detail.findByProps({ className: "tool-io-code-text" })), "Fixture count: 3");
    assert.equal(byClass(root(), "evolve-memory-card").length, 0);
    assert.deepEqual(memoryReads(), [], "the tool detail must not read Memory");
    await click(root().findByProps({ className: "evolve-run-open" }));
    assert.equal(byClass(root(), "tool-detail").length, 0, "opening the task must replace the tool detail");
    assert.deepEqual(memoryReads(), [], "returning from the tool must leave Memory collapsed");
    await click(checkMemory(false, before));
    const expanded = checkMemory(true, before);
    const expected = ["GET " + indexPath, "GET " + historyPath].sort();
    assert.deepEqual(memoryReads().sort(), expected, "the first expansion reads each status once");
    const edited = "keep typing while Memory is open";
    assert.ok(!textarea().props.disabled && !textarea().props.readOnly);
    await act(async () => {
      const change = textarea().props.onChange;
      assert.ok(typeof change === "function");
      await change({ target: { value: edited } });
    });
    await click(expanded);
    const reopen = checkMemory(false, before, edited);
    assert.deepEqual(memoryReads().sort(), expected, "closing must not start another read");
    await click(reopen);
    checkMemory(true, before, edited);
    await click(root().findByProps({ "aria-label": TEXT.workspace.collapsePanel }));
    assert.equal(byClass(root(), "evolve-memory-card").length, 0, "hiding the right panel unmounts Memory");
    await click(root().findByProps({ className: "evolve-run-open" }));
    checkMemory(false, before, edited);
    assert.deepEqual(memoryReads().sort(), [...expected, ...expected].sort(), "the panel reopens without reading Memory");
    // The full-screen task sheet is visible below the column's breakpoint.
    // Crossing it must not discard expanded content or start duplicate reads.
    const resizeTo = async (width: number) => {
      await act(async () => {
        fakeWindow.innerWidth = width;
        fakeWindow.dispatchEvent(new Event("resize"));
      });
    };
    const fullScreenButton = () => root().findByProps({ className: "evolve-task-fullscreen" });
    const openCard = checkMemory(false, before, edited);
    await click(openCard);
    const started = memoryReads();
    await click(fullScreenButton());
    for (const width of [1101, 1100, 980, 1101, 1440, 1100]) {
      await resizeTo(width);
      assert.equal(fullScreenButton().props["aria-pressed"], true);
      assert.equal(byClass(root(), "evolve-memory-card").length, 1, "Memory must stay in full screen at " + width);
      checkMemory(true, before, edited);
      assert.deepEqual(memoryReads(), started);
    }
    await click(fullScreenButton());
    assert.equal(byClass(root(), "evolve-memory-card").length, 0, "normal task column hides at 1100px");
    await resizeTo(1101);
    checkMemory(false, before, edited);
    await resizeTo(1440);
    checkMemory(false, before, edited);
    assert.deepEqual(memoryReads(), started);

  } else {
    assert.equal(byClass(root(), "evolve-memory-card").length, 0, "ordinary chat has no Memory card");
    assert.equal(byClass(root(), "evolve-memory-toggle").length, 0);
  }
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
function nodeToText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(nodeToText).join("");
}
console.log(withTask ? "Memory reads wait for expansion and the draft survives" : "F15 draft survives the queue emptying");
