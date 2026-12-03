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
  else if (path === "/api/health") result = { status: "ok" };
  else if (path === "/api/models") result = [first];
  else if (path === "/api/specialists" || path === "/api/skills") result = [];
  else if (path === "/api/providers") result = { providers: [], presets: [] };
  else if (path === "/api/settings") result = { ...settings, overrides: {} };
  else if (path === "/api/evolve/status") result = { state: "ready", canInitialize: false };
  else if (path === "/api/evolve/runs") result = [];
  else if (path === "/api/inbox" && method === "POST") result = inbox;
  else if (path === "/api/inbox") result = inbox;
  else if (path === "/api/projects") result = [inbox];
  else if (/^\/api\/projects\/[^/]+\/settings$/u.test(path)) result = settings;
  else if (/^\/api\/projects\/[^/]+\/sessions$/u.test(path) && method === "GET") result = [session];
  else if (/^\/api\/sessions\/[^/]+\/(artifact-outputs|files|runs)$/u.test(path)) {
    result = path.endsWith("/runs") ? queued : [];
  } else if (path.endsWith("/cancel") && method === "POST") {
    // The queue card's bin (and the pencil's recall): the server answers with
    // the run's post-cancel snapshot. The scheduler has not taken the row, so
    // the answer is `cancelled` — the case's own queue empties through the
    // app's real path (cancelQueuedRun → commitQueuedRuns → the wrapper's
    // class flip), not through a reassignment only the harness can see.
    const cancelled = queued.find(entry => path.includes(`/runs/${entry.id}/cancel`));
    if (cancelled === undefined || cancelled.status !== "queued") {
      return Response.json({ error: `Unexpected cancel: ${method} ${path}` }, { status: 404 });
    }
    queued = queued.filter(entry => entry.id !== cancelled.id);
    result = { ...cancelled, status: "cancelled" };
  } else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/research$/u.test(path)) result = { items: [] };
  else if (method === "GET" && /^\/api\/sessions\/[^/]+\/idea-tree\/graph$/u.test(path)) result = { graph: null, hasIdeaTreeRun: false, treeIds: [] };
  else if (/^\/api\/sessions\/[^/]+\/usage$/u.test(path)) result = { sessionId, totals: null, byRun: [], byModel: [], byInvocationKind: [], invocations: [] };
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
  const frames = root().findAllByType("div").filter(node => String(node.props.className).split(" ").includes("queue-card-frame"));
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

  // With queued rows the seat is the gray card frame.
  assert.ok(String(seat().props.className).includes("queue-card-frame"), "queued rows seat the composer in the card");
  assert.equal(root().findAllByType("textarea").length, 1);

  // The reader types the next message into the card's composer.
  const before = textarea();
  await act(async () => {
    const change = before.props.onChange;
    assert.ok(typeof change === "function");
    await change({ target: { value: "draft the queue must keep" } });
  });
  assert.equal(textarea().props.value, "draft the queue must keep", "the draft is in the field");

  // The scheduler starts the queued run: the queue empties, the card goes
  // away, and the wrapper swaps its class — but the composer must keep its
  // state, not remount. The transition is driven through the app's own path
  // (F6): the card's bin button goes to cancelQueuedRun, whose cancel the
  // fetch above answers, and whose commit empties queuedRuns — the same
  // chain the product runs when a reader empties the queue — so the class
  // flip below is the wrapper's real render, not a harness-side reassignment.
  const bin = root().findAllByType("button").find(
    node => node.props["aria-label"] === "移出队列" || node.props.title === "移出队列",
  );
  assert.ok(bin, "the queue row renders its remove button");
  await act(async () => {
    const remove = bin.props.onClick;
    assert.ok(typeof remove === "function");
    await remove({} as React.MouseEvent);
  });
  for (let round = 0; round < 4; round += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  }

  assert.ok(String(seat().props.className).includes("composer-seat"),
    "the seat swapped its class when the queue emptied through the app");
  const after = textarea();
  assert.equal(after, before, "the composer instance survived the queue emptying (F15)");
  assert.equal(after.props.value, "draft the queue must keep", "the draft survived the queue emptying (F15)");
  assert.deepEqual(unexpected, []);
} finally {
  await act(async () => { renderer?.unmount(); });
}
function nodeToText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(nodeToText).join("");
}
console.log("F15 draft survives the queue emptying");
